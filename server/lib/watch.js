// Auto-clip: watches the owner's own Twitch and Kick channels and clips every new
// past broadcast on its own. Clips land in the owner's Klipit library on hold:
// nothing is posted anywhere until the owner posts it or turns posting on.
//
// WATCH_CHANNELS  comma list of Twitch channel links (twitch.tv/name)
// WATCH_EMAIL     Klipit account the clips belong to (default: first owner email)
// WATCH_MIN       minutes between checks (default 30)
// WATCH=off       stops the watcher
import { resolveChannel, ClipError } from "./clipper.js";
import { findJobBySource, getSubscriberByEmail, OWNER_EMAILS } from "./supabase.js";
import { normalizeSource } from "../../public/links.js";

const DEFAULT_CHANNELS = "https://www.twitch.tv/hoodstar365";
const rawChannels = () => String(process.env.WATCH_CHANNELS || DEFAULT_CHANNELS).split(",").map((s) => s.trim()).filter(Boolean);
// The separate Kick worker handles authorized live capture. This watcher resolves Twitch VODs only.
const channels = () => rawChannels().map((s) => normalizeSource(s)).filter((l) => l.ok && l.platform === "twitch").map((l) => l.url);
const skipped = () => rawChannels().filter((s) => normalizeSource(s).platform !== "twitch");
const email = () => String(process.env.WATCH_EMAIL || OWNER_EMAILS[0]).toLowerCase();
const everyMin = () => (Number(process.env.WATCH_MIN) >= 5 ? Number(process.env.WATCH_MIN) : 30);

let busy = false;
let state = { at: null, channels: [], notes: {} };
export const watchState = () => ({ ...state, email: email(), every_min: everyMin(), on: process.env.WATCH !== "off" });

// Latest finished broadcast for a channel link, as the exact URL a job is stored under.
async function latestVod(channelUrl) {
  const url = await resolveChannel(channelUrl);
  return url === channelUrl ? null : url; // not a channel link
}

// enqueue({ email, tier, sourceUrl, hold }) is supplied by the server so jobs share its queue.
export async function watchTick(enqueue) {
  if (busy || process.env.WATCH === "off") return state;
  busy = true;
  const notes = {};
  for (const s of skipped()) notes[s] = "skipped: use KICK_APPROVED_CHANNELS for authorized Kick live capture";
  try {
    const who = email();
    const sub = await getSubscriberByEmail(who);
    if (!sub) { state = { at: new Date().toISOString(), channels: channels(), notes: { ...notes, _: `no active Klipit plan for ${who}` } }; return state; }
    for (const ch of channels()) {
      try {
        const vod = await latestVod(ch);
        if (!vod) { notes[ch] = "not a channel link"; continue; }
        if (await findJobBySource(who, vod)) { notes[ch] = "latest broadcast already clipped"; continue; }
        await enqueue({ email: who, tier: sub.tier, sourceUrl: vod, hold: true });
        notes[ch] = "new broadcast queued for clipping";
        console.log("[watch] queued", vod, "from", ch);
      } catch (e) {
        notes[ch] = e instanceof ClipError ? e.message : "could not check right now";
        if (!(e instanceof ClipError)) console.error("[watch]", ch, e.message);
      }
    }
    state = { at: new Date().toISOString(), channels: channels(), notes };
  } catch (e) {
    console.error("[watch]", e.message);
    state = { at: new Date().toISOString(), channels: channels(), notes: { ...notes, _: "error: " + e.message } };
  } finally {
    busy = false;
  }
  return state;
}

export function startWatch(enqueue) {
  const loop = () => watchTick(enqueue).catch(() => {}).finally(() => setTimeout(loop, everyMin() * 60e3).unref?.());
  setTimeout(loop, 60e3).unref?.();
}
