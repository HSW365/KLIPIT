// Shared link normalizer (browser + server). Accepts whatever a person copies from YouTube, Twitch, Kick,
// Instagram, Facebook or any public video page:
// full links, links without https, mobile links, shorts, live, clips, channel links, or a whole pasted sentence.
const reserved = new Set(["videos", "directory", "search", "settings", "downloads", "turbo", "subscriptions", "categories", "browse", "following", "u", "popout", "embed", "moderator", "dashboard"]);
const bad = (error) => ({ ok: false, error });

export function normalizeSource(input) {
  let s = String(input ?? "").trim();
  if (!s) return bad("Paste a stream link first.");
  const found = s.match(/https?:\/\/[^\s"'<>]+/i) || s.match(/(?:^|[\s(])((?:[a-z0-9-]+\.)+(?:com|tv|be)\/[^\s"'<>]*)/i);
  s = (found ? (found[1] || found[0]) : s).replace(/[)\].,;]+$/, "");
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  let u;
  try { u = new URL(s); } catch { return bad("That does not look like a link. Copy it from the address bar or the Share button."); }
  const host = u.hostname.toLowerCase();
  const seg = u.pathname.split("/").filter(Boolean);
  const t = u.searchParams.get("t") || u.searchParams.get("start");

  // Private and internal addresses are never fetched by the server.
  if (host === "localhost" || /\.(?:local|internal|localhost|lan|home|arpa)$/.test(host) || /^[\d.]+$/.test(host) || host.includes(":") || !host.includes("."))
    return bad("Paste the public link of the stream or video.");

  if (/^(?:(?:www|m|music|gaming)\.)?youtube\.com$/.test(host) || host === "youtu.be" || host === "www.youtube-nocookie.com") {
    let id = null;
    if (host === "youtu.be") id = seg[0];
    else if (seg[0] === "watch") id = u.searchParams.get("v");
    else if (["shorts", "live", "embed", "v"].includes(seg[0])) id = seg[1];
    if (id && /^[\w-]{11}$/.test(id)) {
      const url = `https://www.youtube.com/watch?v=${id}` + (t && /^\d+s?$/.test(t) ? `&t=${parseInt(t, 10)}s` : "");
      return { ok: true, platform: "youtube", url };
    }
    // Channel links (youtube.com/@name, /@name/live, /channel/UC..., /c/name) mean "live now, or the latest stream".
    const ch = seg[0]?.startsWith("@") ? seg[0] : ["channel", "c", "user"].includes(seg[0]) && seg[1] ? `${seg[0]}/${seg[1]}` : null;
    if (ch && /^[@\w./-]{2,120}$/.test(ch)) return { ok: true, platform: "youtube", url: `https://www.youtube.com/${ch}`, channel: true };
    return bad("That YouTube link is not a video or a channel. Open the video, the live stream or the channel and copy its link.");
  }

  if (host === "clips.twitch.tv" && seg[0]) return { ok: true, platform: "twitch", url: `https://clips.twitch.tv/${seg[0]}` };
  if (/^(?:(?:www|m)\.)?twitch\.tv$/.test(host)) {
    if (seg[0] === "videos" && /^\d+$/.test(seg[1] || ""))
      return { ok: true, platform: "twitch", url: `https://www.twitch.tv/videos/${seg[1]}` + (t ? `?t=${encodeURIComponent(t)}` : "") };
    if (seg[1] === "clip" && seg[2]) return { ok: true, platform: "twitch", url: `https://www.twitch.tv/${seg[0]}/clip/${seg[2]}` };
    if (seg[0] && !reserved.has(seg[0].toLowerCase()) && /^[a-z0-9_]{3,25}$/i.test(seg[0]) && (seg.length === 1 || ["videos", "schedule", "about"].includes(seg[1])))
      return { ok: true, platform: "twitch", url: `https://www.twitch.tv/${seg[0].toLowerCase()}`, channel: true };
    return bad("That Twitch link is not a VOD, a clip or a channel. Copy the link of the stream or the past broadcast.");
  }

  if (/^(?:www\.)?kick\.com$/.test(host)) {
    if (!seg[0]) return bad("Paste the Kick channel, VOD or clip link.");
    if (seg.length === 1 && u.searchParams.get("clip")) return { ok: true, platform: "kick", url: `https://kick.com/${seg[0]}/clips/${encodeURIComponent(u.searchParams.get("clip"))}` };
    if (seg.length === 1 && /^[a-z0-9_-]{2,40}$/i.test(seg[0])) return { ok: true, platform: "kick", url: `https://kick.com/${seg[0].toLowerCase()}`, channel: true };
    return { ok: true, platform: "kick", url: "https://kick.com/" + seg.map(encodeURIComponent).join("/") };
  }

  // Everything else (Instagram, Facebook, X, TikTok, Rumble and any public video page) goes to the extractor as is.
  u.hash = "";
  const name = [
    [/(?:^|\.)instagram\.com$/, "instagram"], [/(?:^|\.)(?:facebook\.com|fb\.watch|fb\.com)$/, "facebook"],
    [/(?:^|\.)(?:x\.com|twitter\.com)$/, "x"], [/(?:^|\.)tiktok\.com$/, "tiktok"], [/(?:^|\.)rumble\.com$/, "rumble"],
  ].find(([re]) => re.test(host))?.[1] || "web";
  return { ok: true, platform: name, url: u.toString() };
}

export const PLATFORM_NAMES = { youtube: "YouTube", twitch: "Twitch", kick: "Kick", instagram: "Instagram", facebook: "Facebook", x: "X", tiktok: "TikTok", rumble: "Rumble", web: "Video" };
// YouTube and Twitch links were always accepted; every other source asks the person to confirm they may clip it.
export const needsRights = (platform) => !["youtube", "twitch"].includes(platform);

export const platformOf = (v) => { const r = normalizeSource(v); return r.ok ? r.platform : null; };
