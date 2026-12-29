import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pickHighlights, rankCandidates } from "./highlights.js";

const exec = promisify(execFile);
// YouTube often turns away server requests with one player client and serves another. When a yt-dlp call on a
// YouTube link fails that way, it is tried again with the clients that usually still answer servers.
const YT_FALLBACK = String(process.env.YT_CLIENTS || "tv,web_safari,mweb,android_vr").split(",").map((s) => s.trim()).filter(Boolean);
const ytBlock = /player response|not a bot|sign in to confirm|HTTP Error 403|requested format is not available|no video formats|n challenge/i;
async function run(cmd, args, opts) {
  try { return await exec(cmd, args, opts); }
  catch (e) {
    const isYt = cmd === "yt-dlp" && args.some((a) => /youtu\.?be/.test(String(a)));
    if (!isYt || !ytBlock.test(String(e.stderr || e.message))) throw e;
    let last = e;
    for (const client of YT_FALLBACK) {
      try { return await exec(cmd, ["--extractor-args", `youtube:player_client=${client}`, ...args], opts); }
      catch (e2) { last = e2; console.error(`[yt] ${client} client failed:`, String(e2.stderr || e2.message).split("\n").filter((l) => /ERROR/.test(l)).pop() || ""); }
    }
    throw last;
  }
}
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
const HAS_FONT = existsSync(FONT);
const WORK_ROOT = existsSync("/data") ? "/data/work" : os.tmpdir();
// --js-runtimes node: YouTube pages need a JavaScript runtime to unlock their video links; Node is already in the image.
const YTDLP = ["--no-playlist", "--no-warnings", "--socket-timeout", "30", "--retries", "5", "--js-runtimes", "node",
  ...(existsSync("/opt/bgutil/server/build") ? ["--extractor-args", "youtubepot-bgutilscript:server_home=/opt/bgutil/server"] : [])];
// Optional: YouTube cookies (Netscape format) in YT_COOKIES lets YouTube links work from the server.
const COOKIES = path.join(os.tmpdir(), "yt-cookies.txt");
if (process.env.YT_COOKIES) {
  (await import("node:fs")).writeFileSync(COOKIES, process.env.YT_COOKIES.replace(/\\n/g, "\n"));
  YTDLP.push("--cookies", COOKIES);
}

export class ClipError extends Error {}

// Uploaded video files arrive as file:// paths on the server's disk.
const isFile = (u) => typeof u === "string" && u.startsWith("file://");
const filePath = (u) => decodeURIComponent(u.slice("file://".length));

// tier: { clipsPerStream, maxMinutes, resolution, watermark, captions }
export async function clipStream(sourceUrl, tier, onProgress = () => {}, onClip = async () => {}) {
  await fs.mkdir(WORK_ROOT, { recursive: true });
  const work = await fs.mkdtemp(path.join(WORK_ROOT, "klipit-"));
  try {
    onProgress("Reading the stream");
    sourceUrl = await resolveChannel(sourceUrl, onProgress);
    let info = isFile(sourceUrl) ? await probeFile(filePath(sourceUrl)) : await probe(sourceUrl);
    // A broadcast Twitch is still recording reads as live; with a scan range it is clipped like a VOD.
    if (info.isLive && tier.scanFrom === undefined) {
      // Live right now: record the next few minutes of the stream, then clip that recording.
      const secs = liveSeconds(tier);
      onProgress(`Recording ${Math.round(secs / 60)} minutes of the live stream`);
      const file = await captureLive(sourceUrl, secs, work);
      sourceUrl = "file://" + encodeURI(file);
      info = { ...(await probeFile(file)), title: info.title };
    }
    // tier.scanFrom (seconds) scans a later part of a long broadcast, e.g. the last 24 hours of a 24/7 stream.
    const from = isFile(sourceUrl) ? 0 : Math.max(0, Math.floor(tier.scanFrom || 0));
    const window = Math.min(tier.maxMinutes * 60, info.duration ? Math.max(60, info.duration - from) : tier.maxMinutes * 60);

    let picks = [];
    onProgress("Checking for captions");
    const transcript = isFile(sourceUrl) || from ? [] : await fetchTranscript(sourceUrl, work);
    if (transcript.length > 20) {
      onProgress("Finding the best moments");
      picks = await pickHighlights(transcript, tier.clipsPerStream, window).catch((e) => {
        console.error("[highlights] caption pick failed:", e.message);
        return [];
      });
    }
    if (!picks.length) {
      picks = await audioHighlights(sourceUrl, window, tier.clipsPerStream, work, onProgress, from);
    }
    if (!picks.length) throw new ClipError("Klipit could not find clear highlight moments in that stream. Try a longer stream or a different VOD.");

    picks.sort((a, b) => a.start - b.start);
    onProgress("Opening the video");
    // MAX_RES caps output height for small servers (Render starter = 512 MB): 1080p renders get the box killed.
    if (Number(process.env.MAX_RES) && tier.resolution > Number(process.env.MAX_RES)) tier = { ...tier, resolution: Number(process.env.MAX_RES) };
    const media = await mediaUrls(sourceUrl, tier.resolution);
    const clips = [];
    for (let i = 0; i < picks.length; i++) {
      onProgress(`Cutting clip ${i + 1} of ${picks.length}`);
      try {
        const clip = { ...picks[i], file: await renderClip(media, picks[i], tier, work, i) };
        clips.push(clip);
        await onClip(clip, i);
      } catch (e) {
        console.error(`[clipper] clip ${i} failed:`, lastLine(e.stderr || e.message));
      }
    }
    if (!clips.length) throw new ClipError("The clips could not be downloaded from that link. The VOD may be private, deleted or region locked.");
    return { work, clips, title: info.title };
  } catch (e) {
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

// Channel links: Twitch and YouTube channels mean "live now, or the latest broadcast". Kick channels are read live.
const TWITCH_GQL = { "Client-ID": "kimne78kx3ncx6brgo4mv6wki5h1ko", "Content-Type": "application/json" };
export async function resolveChannel(url, onProgress = () => {}) {
  const tw = url.match(/^https?:\/\/(?:www\.|m\.)?twitch\.tv\/([a-z0-9_]{3,25})\/?(?:\?.*)?$/i);
  if (tw && !["videos", "directory", "search", "settings"].includes(tw[1].toLowerCase())) return resolveTwitch(tw[1].toLowerCase(), onProgress);
  const yt = url.match(/^https:\/\/www\.youtube\.com\/((?:@[\w.-]+)|(?:(?:channel|c|user)\/[\w.-]+))\/?$/);
  if (yt) return resolveYouTube(yt[1], onProgress);
  return url;
}

async function resolveTwitch(login, onProgress) {
  onProgress(`Finding ${login}'s stream`);
  try {
    const r = await fetch("https://gql.twitch.tv/gql", {
      method: "POST", headers: TWITCH_GQL, signal: AbortSignal.timeout(20e3),
      body: JSON.stringify({ query: `query{user(login:${JSON.stringify(login)}){stream{id} videos(first:3,type:ARCHIVE,sort:TIME){edges{node{id status}}}}}` }),
    });
    const j = await r.json();
    if (j?.data && !j.data.user) throw new ClipError(`There is no Twitch channel called ${login}.`);
    if (j?.data?.user?.stream?.id) return `https://www.twitch.tv/${login}`; // live now: the live stream gets recorded
    const id = j?.data?.user?.videos?.edges?.map((e) => e.node).find((n) => n.status !== "RECORDING")?.id;
    if (id) return `https://www.twitch.tv/videos/${id}`;
  } catch (e) {
    if (e instanceof ClipError) throw e;
    console.error("[resolve twitch]", login, e.message);
  }
  throw new ClipError(`${login} is not live and has no past broadcasts saved on Twitch. Paste a VOD link instead.`);
}

async function resolveYouTube(ch, onProgress) {
  onProgress("Finding the channel's stream");
  const base = `https://www.youtube.com/${ch}`;
  try {
    const { stdout } = await run("yt-dlp", [...YTDLP, "--skip-download", "--print", "%(id)s\t%(is_live)s", `${base}/live`], { timeout: 60e3, maxBuffer: 1 << 20 });
    const [id, live] = stdout.trim().split("\n").pop().split("\t");
    if (/^[\w-]{11}$/.test(id) && live === "True") return `https://www.youtube.com/watch?v=${id}`;
  } catch { /* not live right now */ }
  for (const tab of ["streams", "videos"]) {
    try {
      const { stdout } = await run("yt-dlp", [...YTDLP.filter((a) => a !== "--no-playlist"), "--flat-playlist", "--playlist-end", "1", "--print", "%(id)s", `${base}/${tab}`], { timeout: 60e3, maxBuffer: 1 << 20 });
      const id = stdout.trim().split("\n").pop();
      if (/^[\w-]{11}$/.test(id)) return `https://www.youtube.com/watch?v=${id}`;
    } catch (e) { console.error("[resolve youtube]", ch, tab, firstLine(e.stderr || e.message)); }
  }
  throw new ClipError("Klipit could not find a live stream or a past stream on that YouTube channel. Paste the video link instead.");
}

// How much of a live stream to record: LIVE_CAPTURE_SECONDS (default 5 minutes), never past the plan's scan limit or 10 minutes.
export const liveSeconds = (tier) => Math.max(90, Math.min(Number(process.env.LIVE_CAPTURE_SECONDS) || 300, 600, (tier?.maxMinutes || 10) * 60));

// Records the next `secs` seconds of a live stream to an MP4 with ffmpeg (stream copy, so it needs almost no memory).
export async function captureLive(url, secs, work) {
  let urls;
  try {
    const { stdout } = await run("yt-dlp", [...YTDLP, "-f", "b[height<=720]/best[height<=720]/b/bv*+ba", "-g", url], { timeout: 90e3, maxBuffer: 1 << 20 });
    urls = stdout.trim().split("\n").filter((l) => /^https?:/.test(l)).slice(0, 2);
  } catch (e) {
    console.error("[live]", url, firstLine(e.stderr || e.message));
  }
  if (!urls?.length) throw new ClipError("Klipit could not open that live stream. If it just ended, paste the link again once the replay is up.");
  const file = path.join(work, "live.mp4");
  const inputs = urls.flatMap((u) => ["-rw_timeout", "20000000", "-i", u]);
  const maps = urls.length > 1 ? ["-map", "0:v:0", "-map", "1:a:0?"] : ["-map", "0:v:0", "-map", "0:a:0?"];
  try {
    await run("ffmpeg", ["-nostdin", "-y", "-loglevel", "error", ...inputs, "-t", String(secs), ...maps, "-c", "copy", "-bsf:a", "aac_adtstoasc", "-movflags", "+faststart", file],
      { timeout: (secs + 120) * 1000, maxBuffer: 1 << 20 });
  } catch (e) {
    // a stream that ends early still leaves a usable recording
    if (!existsSync(file)) throw new ClipError("The live stream stopped before Klipit could record it.");
    console.error("[live] recording ended early:", lastLine(e.stderr || e.message));
  }
  const got = await seconds(file).catch(() => 0);
  if (!(got > 45)) throw new ClipError("The live stream gave Klipit less than a minute of video. Try again while the stream is running, or paste the replay link.");
  return file;
}

async function probe(url) {
  try {
    const { stdout } = await run("yt-dlp", [...YTDLP, "--skip-download", "--print", "%(title)s\t%(duration)s\t%(is_live)s", url], { maxBuffer: 1 << 20, timeout: 90e3 });
    const [title, dur, live] = stdout.trim().split("\n").pop().split("\t");
    return { title: title || "Stream", duration: Number(dur) || 0, isLive: live === "True" };
  } catch (e) {
    const msg = String(e.stderr || e.message).split("\n").filter((l) => /ERROR/.test(l)).pop() || firstLine(e.stderr || e.message);
    console.error("[probe]", url, msg);
    if (/sign in|bot|player response|isn.t available|video unavailable/i.test(msg) && /youtu/i.test(url))
      throw new ClipError("YouTube blocked Klipit from opening this video. Download it (YouTube Studio > Content > Download) and tap Upload the video file.");
    if (/kick\.com/i.test(url)) {
      if (/^https:\/\/kick\.com\/[\w-]+$/i.test(url)) throw new ClipError("That Kick channel is not live right now, or Kick turned Klipit away. Paste a Kick VOD or clip link, or upload the recording.");
      throw new ClipError("Kick did not let Klipit open that video. Download it from Kick and tap Upload the video file.");
    }
    if (/instagram\.com/i.test(url)) throw new ClipError("Instagram only shows that video to signed-in viewers. Save the video (or the live replay) and tap Upload the video file.");
    if (/facebook\.com|fb\.watch/i.test(url) && /login|log in|private|cannot parse|unavailable/i.test(msg)) throw new ClipError("Facebook keeps that video private. Make the video public, or download it and tap Upload the video file.");
    if (/unsupported url/i.test(msg)) throw new ClipError("Klipit could not find a video on that page. Open the stream or video itself and copy its link.");
    throw new ClipError(`Could not open that link. ${msg.replace(/^ERROR:\s*/, "")}`);
  }
}

async function probeFile(file) {
  const dur = await seconds(file);
  if (!(dur > 30)) throw new ClipError("That file is not a video Klipit can read, or it is shorter than 30 seconds. Upload an MP4 or MOV of the stream.");
  return { title: path.basename(file).replace(/\.[a-z0-9]+$/i, "").replace(/[_-]+/g, " ").trim() || "Stream", duration: dur, isLive: false };
}

async function fetchTranscript(url, work) {
  try {
    await run("yt-dlp", [...YTDLP, "--skip-download", "--write-auto-subs", "--write-subs", "--sub-langs", "en.*,en", "--sub-format", "vtt",
      "-o", path.join(work, "src.%(ext)s"), url], { timeout: 120e3 });
  } catch {
    return [];
  }
  const vtt = (await fs.readdir(work)).find((f) => f.endsWith(".vtt"));
  return vtt ? parseVtt(await fs.readFile(path.join(work, vtt), "utf8")) : [];
}

// No captions (most Twitch/Kick VODs): find the loudest reactions in the audio, transcribe just those
// windows locally, then let Claude pick and title the best ones.
async function audioHighlights(url, windowSec, count, work, onProgress, from = 0) {
  onProgress("Listening to the stream");
  let src;
  if (isFile(url)) src = filePath(url);
  else {
    const { stdout: audioUrl } = await run("yt-dlp", [...YTDLP, "-f", "bestaudio/worst", "-g", url], { timeout: 90e3 });
    src = audioUrl.trim().split("\n")[0];
  }
  const local = path.join(work, "audio.ogg");
  const rms = await loudnessPerSecond(src, windowSec, local, from, (s) => onProgress(`Listening to the stream (${Math.min(99, Math.round((s / windowSec) * 100))}%)`));
  if (rms.length < 30) return [];

  // smooth over 3s, score against a rolling 2-minute baseline so loud games don't drown everything
  const sm = rms.map((_, i) => avg(rms.slice(Math.max(0, i - 1), i + 2)));
  const score = sm.map((v, i) => v - avg(sm.slice(Math.max(0, i - 60), i + 60)));
  // skip the "starting soon" intro and the outro, where streams are usually not in the game yet
  const intro = !from && rms.length > 1800 ? Math.min(600, rms.length * 0.08) : 0;
  const outro = !from && rms.length > 1800 ? 180 : 0;
  score.forEach((_, i) => { if (i < intro || i > rms.length - outro) score[i] = -Infinity; });
  const order = score.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]);
  const peaks = [];
  const want = count + Math.min(count, 8);
  for (const [v, i] of order) {
    if (peaks.length >= want || !Number.isFinite(v)) break;
    if (peaks.every((p) => Math.abs(p - i) > 90)) peaks.push(i);
  }
  const cands = peaks.map((p) => ({ start: Math.max(0, Math.min(p - 45, rms.length - 75)), end: Math.min(rms.length, Math.max(p + 30, 75)), peak: p, loud: +score[p].toFixed(1), text: "" }));

  // transcribe the strongest spikes only, so long streams stay fast
  const audio = existsSync(local) ? local : src;
  const toHear = new Set([...cands.keys()].sort((a, b) => cands[b].loud - cands[a].loud).slice(0, Math.min(cands.length, 20)));
  onProgress("Transcribing the loudest moments");
  const wavs = [];
  for (let i = 0; i < cands.length; i++) {
    if (!toHear.has(i)) { wavs.push(null); continue; }
    const f = path.join(work, `cand_${i}.wav`);
    try {
      await run("ffmpeg", ["-y", "-loglevel", "error", "-ss", String(cands[i].start), "-t", String(cands[i].end - cands[i].start), "-i", audio,
        "-ac", "1", "-ar", "16000", f], { timeout: 120e3 });
      wavs.push(f);
    } catch {
      wavs.push(null);
    }
  }
  try {
    const ok = wavs.filter(Boolean);
    const { stdout } = await run("python3", [path.join(HERE, "transcribe.py"), ...ok], { timeout: 15 * 60e3, maxBuffer: 8 << 20 });
    const texts = JSON.parse(stdout.trim().split("\n").pop());
    let k = 0;
    wavs.forEach((w, i) => { if (w) cands[i].text = texts[k++] || ""; });
  } catch (e) {
    console.error("[clipper] transcribe failed:", firstLine(e.stderr || e.message));
  }

  onProgress("Picking the best moments");
  // times so far count from the start of the scanned part; clips are cut from the whole broadcast
  if (from) cands.forEach((c) => { c.start += from; c.end += from; c.peak += from; });
  return rankCandidates(cands, count);
}

function loudnessPerSecond(src, windowSec, saveTo, from, onSec) {
  return new Promise((resolve, reject) => {
    const args = ["-hide_banner", "-nostats", ...(from ? ["-ss", String(from)] : []), "-t", String(windowSec), "-i", src, "-vn", "-ac", "1",
      "-af", "aresample=8000,asetnsamples=n=8000:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-",
      "-f", "null", "-",
      "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-c:a", "libopus", "-b:a", "24k", "-y", saveTo];
    const p = spawn("ffmpeg", args);
    const vals = []; let buf = ""; let last = 0;
    p.stdout.on("data", (d) => {
      buf += d;
      const lines = buf.split("\n"); buf = lines.pop();
      for (const l of lines) {
        const m = l.match(/RMS_level=(-?[\d.]+|-inf)/);
        if (m) {
          vals.push(m[1] === "-inf" ? -90 : Math.max(-90, Number(m[1])));
          if (vals.length - last >= 300) { last = vals.length; onSec(vals.length); }
        }
      }
    });
    p.stderr.on("data", () => {});
    p.on("error", reject);
    p.on("close", () => resolve(vals));
  });
}

function parseVtt(raw) {
  const out = [];
  for (const b of raw.replace(/\r/g, "").split("\n\n")) {
    const m = b.match(/(\d{2}:\d{2}:\d{2}\.\d{3})\s+-->\s+(\d{2}:\d{2}:\d{2}\.\d{3})/);
    if (!m) continue;
    const text = b.split("\n").filter((l) => !l.includes("-->") && !/^\d+$/.test(l.trim()) && l.trim() !== "WEBVTT")
      .join(" ").replace(/<[^>]+>/g, "").trim();
    if (text) out.push({ start: toSec(m[1]), end: toSec(m[2]), text });
  }
  return out.filter((c, i) => i === 0 || c.text !== out[i - 1].text);
}

// Direct stream URLs (video, plus audio when separate), resolved once per job.
async function mediaUrls(url, res) {
  if (isFile(url)) return { urls: [filePath(url)], page: null, format: null };
  const { stdout } = await run("yt-dlp", [...YTDLP, "-f", `bv*[height<=${res}]+ba/b[height<=${res}]/b`, "-g", url], { timeout: 120e3 });
  const urls = stdout.trim().split("\n").filter((l) => /^https?:/.test(l));
  if (!urls.length) throw new ClipError("Could not open the video for that link.");
  return { urls: urls.slice(0, 2), page: url, format: `bv*[height<=${res}]+ba/b[height<=${res}]/b` };
}

async function renderClip(media, pick, tier, work, i) {
  const out = path.join(work, `clip_${i}.mp4`);
  const dur = pick.end - pick.start;
  // A: fetch only the stream pieces that cover the moment (HLS), or read it directly (progressive video)
  try {
    const hls = media.page !== null && media.urls[0].includes("m3u8");
    let inputs;
    if (hls && media.urls.length === 1) {
      const { file, offset } = await hlsCut(media.urls[0], pick.start, dur, path.join(work, `hls_${i}.ts`));
      inputs = ["-ss", String(offset), "-t", String(dur), "-i", file];
    } else {
      inputs = media.urls.flatMap((u) => ["-ss", String(pick.start), "-t", String(dur), "-i", u]);
    }
    await encode(inputs, media.urls.length > 1 ? "1:a?" : "0:a?", pick, tier, out);
    await fs.rm(path.join(work, `hls_${i}.ts`), { force: true }).catch(() => {});
    if ((await seconds(out)) > dur * 0.6) return out;
    console.error(`[clipper] clip ${i}: direct read came back short, retrying with a section download`);
  } catch (e) {
    console.error(`[clipper] clip ${i} direct read failed:`, lastLine(e.stderr || e.message));
  }
  if (!media.page) throw new Error("could not cut this moment from the uploaded file");
  // B: download the section, then encode from disk
  const raw = path.join(work, `seg_${i}.mp4`);
  const pad = 3;
  await run("yt-dlp", [...YTDLP, "-f", media.format, "--download-sections", `*${Math.max(0, pick.start - pad)}-${pick.end + pad}`,
    "--merge-output-format", "mp4", "-o", raw, media.page], { timeout: 10 * 60e3 });
  const seg = existsSync(raw) ? raw : path.join(work, (await fs.readdir(work)).find((f) => f.startsWith(`seg_${i}.`)) || "missing");
  const lead = pick.start - Math.max(0, pick.start - pad);
  await encode(["-ss", String(lead), "-t", String(dur), "-i", seg], "0:a?", pick, tier, out);
  await fs.rm(seg, { force: true }).catch(() => {});
  if ((await seconds(out)) < dur * 0.6) throw new Error("clip came back empty");
  return out;
}

// Download just the HLS segments that cover [start, start+dur]. Returns the local file and where the moment starts in it.
async function hlsCut(playlistUrl, start, dur, outFile) {
  let url = playlistUrl;
  let text = await (await fetch(url)).text();
  if (text.includes("#EXT-X-STREAM-INF")) {
    const v = text.split("\n").find((l) => l.trim() && !l.startsWith("#"));
    url = new URL(v.trim(), url).href;
    text = await (await fetch(url)).text();
  }
  const lines = text.split("\n").map((l) => l.trim());
  const segs = []; let t = 0, d = 0, init = null;
  for (const l of lines) {
    if (l.startsWith("#EXT-X-MAP")) { const m = l.match(/URI="([^"]+)"/); if (m) init = new URL(m[1], url).href; }
    else if (l.startsWith("#EXTINF:")) d = parseFloat(l.slice(8));
    else if (l && !l.startsWith("#")) { segs.push({ uri: new URL(l, url).href, t0: t, t1: t + d }); t += d; d = 0; }
  }
  const need = segs.filter((g) => g.t1 > start && g.t0 < start + dur);
  if (!need.length) throw new Error("moment is outside the stream");
  const fh = await fs.open(outFile, "w");
  try {
    const get = async (u) => {
      let r = await fetch(u);
      if (!r.ok && /-unmuted\.ts/.test(u)) r = await fetch(u.replace("-unmuted.ts", "-muted.ts"));
      if (!r.ok) throw new Error(`segment ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    };
    if (init) await fh.write(await get(init));
    for (const g of need) await fh.write(await get(g.uri));
  } finally {
    await fh.close();
  }
  return { file: outFile, offset: Math.max(0, start - need[0].t0) };
}

async function encode(inputs, audioMap, pick, tier, out) {
  const W = tier.resolution === 1080 ? 1080 : 720;
  const H = Math.round((W * 16) / 9);
  // Feed-ready vertical: the full gameplay frame over a blurred fill, so nothing important gets cropped off.
  // Blur is done at quarter size then scaled up: same look, a fraction of the CPU.
  let fc = `[0:v]fps=30,split[a][b];[a]scale=${W / 4}:${H / 4}:force_original_aspect_ratio=increase,crop=${W / 4}:${H / 4},boxblur=6:2,eq=brightness=-0.12,scale=${W}:${H}[bg];` +
    `[b]scale=${Math.round(W * 1.28 / 2) * 2}:-2:flags=fast_bilinear,crop=${W}:ih[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2`;
  if (tier.captions && pick.caption && HAS_FONT) fc += "," + drawtext(pick.caption, "y=h*0.16", Math.round(W / 17), 1, true);
  if (tier.watermark && HAS_FONT) fc += "," + drawtext("KLIPIT", "y=h*0.86", Math.round(W / 26), 0.7, false);
  fc += ",format=yuv420p[v]";
  // Cap decoder threads too: unset, ffmpeg opens one per host core and a 1080p HLS input alone can pass 512 MB.
  const capped = inputs.flatMap((a) => (a === "-i" ? ["-threads", "2", "-i"] : [a]));
  await run("ffmpeg", ["-y", "-loglevel", "error", ...capped, "-filter_complex", fc, "-map", "[v]", "-map", audioMap,
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "23", "-threads", "2", "-filter_threads", "1", "-x264-params", "rc-lookahead=10", "-c:a", "aac", "-b:a", "160k",
    "-movflags", "+faststart", out], { timeout: 10 * 60e3, maxBuffer: 16 << 20 });
}

async function seconds(file) {
  try {
    const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=duration:format=duration",
      "-of", "default=nw=1:nk=1", file]);
    return Math.max(0, ...stdout.split("\n").map(Number).filter(Number.isFinite));
  } catch {
    return 0;
  }
}

function drawtext(text, y, size, alpha, box) {
  const lines = wrapText(text.toUpperCase(), 22);
  return lines.map((l, k) => {
    const safe = l.replace(/[\\':,]/g, (c) => "\\" + c).replace(/%/g, "\\%");
    return `drawtext=fontfile=${FONT}:text='${safe}':fontcolor=white@${alpha}:fontsize=${size}:` +
      (box ? `box=1:boxcolor=black@0.55:boxborderw=${Math.round(size / 3)}:` : `borderw=2:bordercolor=black@0.6:`) +
      `x=(w-text_w)/2:${y}+${k * Math.round(size * 1.45)}`;
  }).join(",");
}

function wrapText(s, n) {
  const out = []; let cur = "";
  for (const w of s.split(/\s+/)) {
    if ((cur + " " + w).trim().length > n && cur) { out.push(cur); cur = w; } else cur = (cur + " " + w).trim();
  }
  if (cur) out.push(cur);
  return out.slice(0, 3);
}

const avg = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1);
function toSec(t) { const [h, m, s] = t.split(":"); return Math.round(+h * 3600 + +m * 60 + parseFloat(s)); }
function lastLine(s) { return String(s).trim().split("\n").filter((l) => !/Skip \(/.test(l)).pop() || String(s); }
function firstLine(s) { return String(s).split("\n").find((l) => l.trim()) || String(s); }
