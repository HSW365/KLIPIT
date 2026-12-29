/* Klipit web app: paste any link, plans + checkout, sign in, clip library, billing. */
import { normalizeSource, needsRights, PLATFORM_NAMES } from "/links.js";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const KEY = "klipit.token", PEND = "klipit.pending";
const lsGet = (k, st = localStorage) => { try { return st.getItem(k); } catch { return null; } };
const lsSet = (k, v, st = localStorage) => { try { st.setItem(k, v); } catch {} };
const lsDel = (k, st = localStorage) => { try { st.removeItem(k); } catch {} };
let token = lsGet(KEY);
let me = null;
let pollTimer = null;

async function api(path, { method = "GET", body } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  } catch {
    throw new Error("No connection. Check your internet and try again.");
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && token) signOut(true);
  if (!res.ok) throw new Error(data.error || "Something went wrong. Try again.");
  return data;
}

const esc = (s) => String(s ?? "").replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" }[c]));
const clock = (s) => {
  s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return (h ? `${h}:${String(m).padStart(2, "0")}` : m) + ":" + String(r).padStart(2, "0");
};
const ago = (iso) => {
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 60) return "just now"; if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`; return new Date(iso).toLocaleDateString();
};
function toast(m) {
  const t = $("#toast"); t.textContent = m; t.classList.add("on");
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove("on"), 2800);
}
function busy(btn, on, label) {
  if (!btn) return;
  if (on) { btn.dataset.l = btn.textContent; btn.textContent = label || "Working"; btn.disabled = true; }
  else { btn.textContent = btn.dataset.l || btn.textContent; btn.disabled = false; }
}
const msg = (el, text) => { el.textContent = text || ""; };
const openDialog = (d) => { if (d.showModal) { if (!d.open) d.showModal(); } else d.setAttribute("open", ""); };
const closeDialog = (d) => { if (d.close) d.close(); else d.removeAttribute("open"); };

// ---------- dialogs ----------
$$("dialog").forEach((d) => d.addEventListener("click", (e) => { if (e.target === d || e.target.closest("[data-close]")) closeDialog(d); }));
$$("[data-open=auth]").forEach((b) => b.addEventListener("click", () => openAuth()));
function openAuth(note) {
  $("#auth-note").textContent = note || "Use the email on your plan and your order code. It starts with KL-.";
  msg($("#si-msg"), "");
  openDialog($("#auth"));
  setTimeout(() => $("#si-email").focus(), 60);
}
// "Sign in" links open the dialog when signed out; "My clips" just scrolls.
$$("[data-acct]").forEach((a) => a.closest("a")?.addEventListener("click", (e) => {
  if (!(token && me)) { e.preventDefault(); openAuth(); }
}));

// ---------- paste box ----------
const url = $("#url"), say = $("#say"), SAY_DEFAULT = say.textContent;
function setSay(text, kind) { say.textContent = text; say.className = "say" + (kind ? " " + kind : ""); }
function detect() {
  const v = url.value.trim();
  const r = v ? normalizeSource(v) : null;
  $$(".chip").forEach((c) => c.classList.toggle("on", !!(r?.ok && c.dataset.p === r.platform)));
  if (!v) setSay(SAY_DEFAULT);
  else if (r.ok) setSay(`Looks good. ${PLATFORM_NAMES[r.platform] || "Video"} link ready${r.channel ? " (live now or the latest stream)" : ""}.`, "ok");
  else setSay(r.error, v.length > 12 ? "err" : "");
  return r;
}
url.addEventListener("input", detect);
url.addEventListener("paste", () => setTimeout(detect, 0));
$("#pastebtn").addEventListener("click", async () => {
  try {
    const t = await navigator.clipboard.readText();
    if (!t.trim()) return toast("Nothing copied yet. Copy a stream link first.");
    url.value = t.trim(); detect(); url.focus();
  } catch { url.focus(); toast("Long-press or press Ctrl+V to paste into the box."); }
});

$("#paste").addEventListener("submit", async (e) => {
  e.preventDefault();
  const r = detect();
  if (!url.value.trim()) { url.focus(); return setSay("Paste a stream link first.", "err"); }
  if (!r.ok) return setSay(r.error, "err");
  if (!(token && me)) {
    lsSet(PEND, r.url);
    setSay("Your link is saved. Pick a plan and Klipit starts on it.", "ok");
    return pickPlan();
  }
  if (!me.plan) { lsSet(PEND, r.url); return pickPlan(); }
  await startClip(r.url);
});

// Straight to the plans, never a sign-in box a new visitor has no code for.
function pickPlan() {
  if (tiers.length) openBuy("pro"); else $("#pricing").scrollIntoView();
}

async function startClip(sourceUrl) {
  const kick = needsRights(normalizeSource(sourceUrl).platform);
  if (kick && !window.confirm("Only clip streams you own or have permission to use. Do you own this stream or have permission to clip it, including any music or third-party material?")) return;
  const go = $("#go");
  busy(go, true, "Starting");
  try {
    await api("/api/clip", { method: "POST", body: { sourceUrl, rightsConfirmed: kick } });
    url.value = ""; $$(".chip").forEach((c) => c.classList.remove("on"));
    setSay("Got it. Klipit is on it. Watch your clips below, or leave and come back.", "ok");
    await loadMe();
    $("#library").scrollIntoView();
  } catch (err) {
    setSay(err.message, "err");
  } finally { busy(go, false); }
}

// ---------- upload a video file (for links Klipit's server can't open) ----------
const upBtn = $("#upbtn"), upFile = $("#upfile");
upBtn?.addEventListener("click", () => {
  if (!(token && me)) return openAuth("Sign in, then upload the stream's video file.");
  if (!me.plan) { toast("Pick a plan to start clipping."); return $("#pricing").scrollIntoView(); }
  upFile.value = ""; upFile.click();
});
upFile?.addEventListener("change", () => { const f = upFile.files?.[0]; if (f) uploadVideo(f); });

async function uploadVideo(file) {
  const mb = (n) => (n / 1048576).toFixed(0);
  upBtn.disabled = true;
  const leave = (e) => { e.preventDefault(); e.returnValue = ""; };
  window.addEventListener("beforeunload", leave);
  try {
    setSay(`Getting ready to upload ${file.name}`, "ok");
    const { id, chunk } = await api("/api/upload/start", { method: "POST", body: { name: file.name, size: file.size } });
    let sent = 0, fails = 0;
    while (sent < file.size) {
      const part = file.slice(sent, Math.min(file.size, sent + chunk));
      let res;
      try {
        res = await fetch(`/api/upload/${id}?offset=${sent}`, { method: "PUT", headers: { "Content-Type": "application/octet-stream", Authorization: `Bearer ${token}` }, body: part });
      } catch { res = null; }
      const data = res ? await res.json().catch(() => ({})) : {};
      if (res && (res.ok || res.status === 409) && Number.isFinite(data.received)) { sent = data.received; fails = 0; }
      else if (res && res.status !== 500 && res.status < 502) throw new Error(data.error || "The upload stopped. Pick the file again.");
      else if (++fails > 5) throw new Error("The upload keeps dropping. Check your internet and pick the file again.");
      else { await new Promise((r) => setTimeout(r, 2000 * fails)); continue; }
      setSay(`Uploading ${file.name}: ${Math.floor((sent / file.size) * 100)}% (${mb(sent)} of ${mb(file.size)} MB). Keep this page open.`, "ok");
    }
    await api(`/api/upload/${id}/finish`, { method: "POST" });
    setSay("Upload done. Klipit is clipping it now. Watch your clips below, or leave and come back.", "ok");
    await loadMe();
    $("#library").scrollIntoView();
  } catch (err) {
    setSay(err.message, "err");
  } finally {
    upBtn.disabled = false;
    window.removeEventListener("beforeunload", leave);
  }
}

// ---------- plans + checkout ----------
let tiers = [], buyTier = null;
(async function loadTiers() {
  const el = $("#tiers");
  try {
    tiers = await api("/api/tiers");
    el.innerHTML = tiers.map((t, i) => `
      <div class="tier ${i === 1 ? "feature" : ""}">
        ${i === 1 ? '<div class="pop">Most popular</div>' : ""}
        <h3>${esc(t.name)}</h3>
        <div class="price">$${t.priceUsd}<small>/month</small></div>
        <ul>
          <li>${t.clipsPerStream} clips per stream</li>
          <li>Scans up to ${t.maxMinutes >= 60 ? `${t.maxMinutes / 60} hour${t.maxMinutes > 60 ? "s" : ""}` : `${t.maxMinutes} minutes`} of stream</li>
          <li>${t.resolution}p vertical clips</li>
          <li>${t.captions ? "Hook caption burned in" : "Clean cuts, no caption"}</li>
          <li>${t.watermark ? "Klipit watermark" : "No watermark"}</li>
        </ul>
        <button class="btn ${i === 1 ? "btn-sun" : "btn-ghost"}" type="button" data-tier="${t.key}">Choose ${esc(t.name)}</button>
      </div>`).join("");
    $$("button[data-tier]", el).forEach((b) => b.addEventListener("click", () => openBuy(b.dataset.tier)));
    // QR / ad links land straight on sign up: ?signup or ?signup=starter|pro|elite
    const want = new URLSearchParams(location.search).get("signup") ?? (/^#(signup|join)$/.test(location.hash) ? "" : null);
    if (want !== null) {
      history.replaceState(null, "", location.pathname + "#pricing");
      openBuy(tiers.some((x) => x.key === want) ? want : "pro");
    }
  } catch {
    el.innerHTML = '<p class="lede">Plans did not load. Refresh the page, or visit hsw365.net.</p>';
  }
})();

// How people pay: Cash App, Zelle, and card (Stripe when it is set up, otherwise the hsw365.net store listing).
let payOpts = { card: false, storeTiers: [], cashapp: "$hsw365", zelle: "856-796-8081", payee: "HSW365 Media LLC" };
let buyMethod = "cashapp";
api("/api/pay-options").then((o) => { payOpts = o; if ($("#buy").open) paintBuy(); }).catch(() => {});
const cardFor = (key) => payOpts.card || (payOpts.storeTiers || []).includes(key);

function paintBuy() {
  const t = tiers.find((x) => x.key === buyTier);
  $("#buy-plan").textContent = `${t.name} · $${t.priceUsd} a month`;
  $("#buy-pick").innerHTML = tiers.map((x) => `<button type="button" role="radio" aria-checked="${x.key === buyTier}" data-pick="${x.key}"><b>$${x.priceUsd}</b><span>${esc(x.name)} · ${x.clipsPerStream} clips</span></button>`).join("");
  $$("button[data-pick]", $("#buy-pick")).forEach((b) => b.addEventListener("click", () => { buyTier = b.dataset.pick; paintBuy(); }));
  const methods = [["cashapp", "Cash App", payOpts.cashapp], ["zelle", "Zelle", payOpts.zelle]];
  if (cardFor(buyTier)) methods.push(["card", "Card", payOpts.card ? "Stripe" : "Card, Apple Pay, PayPal"]);
  if (!methods.some(([k]) => k === buyMethod)) buyMethod = "cashapp";
  $("#buy-method").innerHTML = methods.map(([k, n, sub]) => `<button type="button" role="radio" aria-checked="${k === buyMethod}" data-method="${k}"><b>${n}</b><span>${esc(sub)}</span></button>`).join("");
  $$("button[data-method]", $("#buy-method")).forEach((b) => b.addEventListener("click", () => { buyMethod = b.dataset.method; paintBuy(); }));
  $("#buy-handle-f").hidden = buyMethod === "card";
  $("#buy-handle-l").textContent = buyMethod === "cashapp" ? "Your $cashtag" : "Name on your Zelle account";
  $("#buy-handle").placeholder = buyMethod === "cashapp" ? "$yourcashtag" : "First Last";
  $("#buy-go").textContent = buyMethod === "card" ? "Continue to card checkout" : `Get my ${buyMethod === "cashapp" ? "Cash App" : "Zelle"} order code`;
}
function openBuy(key) {
  buyTier = key; paintBuy(); msg($("#buy-msg"), "");
  $("#buy-form").hidden = false; $("#buy-pay").hidden = true; $("#buy-pick").hidden = false; $("#buy-note").hidden = false;
  $("#buy-note").textContent = lsGet(PEND) ? "Your stream link is saved. Open Klipit here once your plan is on and it starts." : "This email is your login. Pay by Cash App, Zelle or card.";
  if (me?.email) $("#buy-email").value = me.email;
  openDialog($("#buy"));
  setTimeout(() => $("#buy-email").focus(), 60);
}
function showPay(o, pay) {
  $("#buy-form").hidden = true; $("#buy-pick").hidden = true; $("#buy-note").hidden = true; $("#buy-pay").hidden = false;
  $("#pay-note").innerHTML = o.method === "store" ? 'Your order code is <b id="pay-code"></b>. It is already attached to the checkout.' : 'Put <b id="pay-code"></b> in the payment note.';
  $("#pay-code").textContent = o.code;
  const open = $("#pay-open");
  if (o.method === "cashapp") {
    $("#pay-what").textContent = `Send $${o.amount} on Cash App to finish your ${o.tier} plan.`;
    $("#pay-to").innerHTML = `Cash App <b>${esc(pay.to)}</b>, amount <b>$${o.amount}</b>`;
    open.textContent = "Open Cash App"; open.href = pay.url; open.hidden = false;
  } else if (o.method === "zelle") {
    $("#pay-what").textContent = `Send $${o.amount} by Zelle to finish your ${o.tier} plan.`;
    $("#pay-to").innerHTML = `Zelle <b>${esc(pay.to)}</b> (${esc(pay.payee || "")}), amount <b>$${o.amount}</b>`;
    open.hidden = true;
  } else {
    $("#pay-what").textContent = `Pay $${o.amount} by card, Apple Pay or PayPal on hsw365.net.`;
    $("#pay-to").innerHTML = `Checkout opens on <b>hsw365.net</b>, amount <b>$${o.amount}</b>`;
    open.textContent = "Open card checkout"; open.href = pay.url; open.hidden = false;
  }
}
$("#buy-signin").addEventListener("click", () => { closeDialog($("#buy")); openAuth(); });
$("#buy-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("#buy-email").value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return msg($("#buy-msg"), "Enter a valid email.");
  const btn = $("button[type=submit]", e.target);
  if (buyMethod === "card" && payOpts.card) {
    busy(btn, true, "Opening checkout");
    try {
      const { url: to } = await api("/api/checkout", { method: "POST", body: { tier: buyTier, email } });
      location.href = to;
    } catch (err) { busy(btn, false); msg($("#buy-msg"), err.message); }
    return;
  }
  const payerHandle = $("#buy-handle").value.trim();
  if (buyMethod !== "card" && payerHandle.length < 2) return msg($("#buy-msg"), buyMethod === "cashapp" ? "Add your $cashtag so we can match your payment." : "Add the name on your Zelle account so we can match your payment.");
  busy(btn, true, "Saving your order");
  try {
    const r = await api("/api/order", { method: "POST", body: { tier: buyTier, email, method: buyMethod === "card" ? "store" : buyMethod, payerHandle } });
    token = r.token; lsSet(KEY, token);
    showPay(r.order, r.pay);
    loadMe();
    if (r.order.method === "store") window.open(r.pay.url, "_blank", "noopener");
  } catch (err) { msg($("#buy-msg"), err.message); }
  finally { busy(btn, false); }
});

// Owner: Cash App / Zelle / store orders to match and turn on.
async function loadOwnerOrders() {
  const box = $("#owner-orders");
  if (!me?.plan?.owner) { box.hidden = true; return; }
  try {
    const { orders } = await api("/api/owner/orders");
    const pending = orders.filter((o) => o.status === "pending");
    const label = { cashapp: "Cash App", zelle: "Zelle", store: "Card (hsw365.net)" };
    box.hidden = false;
    box.innerHTML = `<b>Payments to match (${pending.length})</b>` + (pending.length ? pending.map((o) => `
      <div class="oo"><div><b>${esc(o.code)}</b> · $${(o.amount_cents / 100).toFixed(2)} ${esc(o.tier)} · ${esc(label[o.method] || o.method)}${o.payer_handle ? " from " + esc(o.payer_handle) : ""}<br><span>${esc(o.email)} · ${new Date(o.created_at).toLocaleString()}</span></div>
      <div><button class="btn btn-sun btn-sm" type="button" data-oo="approve" data-id="${esc(o.id)}">Paid, turn on</button><button class="btn btn-ghost btn-sm" type="button" data-oo="reject" data-id="${esc(o.id)}">Not paid</button></div></div>`).join("") : '<span>No payments waiting.</span>');
    $$("button[data-oo]", box).forEach((b) => b.addEventListener("click", async () => {
      busy(b, true, "Saving");
      try { await api(`/api/owner/orders/${b.dataset.id}/${b.dataset.oo}`, { method: "POST" }); toast(b.dataset.oo === "approve" ? "Plan turned on" : "Order closed"); loadOwnerOrders(); }
      catch (err) { busy(b, false); toast(err.message); }
    }));
  } catch (err) { box.hidden = true; }
}

// ---------- auth ----------
$("#signin").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("#si-email").value.trim(), proof = $("#si-proof").value.trim();
  if (!email || !proof) return msg($("#si-msg"), "Enter your email and your order code.");
  const btn = $("button[type=submit]", e.target);
  busy(btn, true, "Signing in");
  try {
    const r = await api("/api/auth/signin", { method: "POST", body: { email, proof } });
    token = r.token; lsSet(KEY, token); $("#si-proof").value = "";
    closeDialog($("#auth"));
    await loadMe(); toast("Signed in");
    resumePending();
  } catch (err) { msg($("#si-msg"), err.message); }
  finally { busy(btn, false); }
});

function signOut(expired) {
  token = null; me = null; lsDel(KEY); clearTimeout(pollTimer);
  if (!expired) { lsDel("hsw_owner"); window.hswOwner?.signOut(); }
  render();
  // Owner PIN session still good: sign straight back in instead of asking for email + card.
  if (expired && lsGet("hsw_owner")) { ownerSignIn(); return; }
  if (expired) openAuth("Your session ended. Sign in again.");
}
$("#signout").addEventListener("click", () => { signOut(); toast("Signed out"); });
$("#billing").addEventListener("click", async (e) => {
  busy(e.currentTarget, true, "Opening");
  try { location.href = (await api("/api/portal", { method: "POST" })).url; }
  catch (err) { toast(err.message); busy(e.currentTarget, false); }
});

// A link pasted before sign-in is saved, then started once the person is in.
function resumePending() {
  const p = lsGet(PEND);
  if (!p || !(token && me) || (!me.plan && me.order)) return; // payment still being matched: keep the link for later
  lsDel(PEND);
  url.value = p; detect();
  if (me.plan) startClip(p); else { toast("Pick a plan to start. Your link is saved."); $("#pricing").scrollIntoView(); lsSet(PEND, p); }
}

// ---------- account + library ----------
async function loadMe() {
  if (!token) return render();
  try { me = await api("/api/me"); } catch (err) { if (token) toast(err.message); }
  render();
}

function render() {
  const signed = !!(token && me);
  $("#gate").hidden = signed; $("#app").hidden = !signed;
  $$("[data-acct]").forEach((a) => (a.textContent = signed ? "My clips" : "Sign in"));
  if (!signed) return;
  const p = me.plan;
  $("#me-email").textContent = me.email;
  $("#plan-pill").textContent = p ? (p.owner ? "VIP · Owner · All access" : p.name) : "No active plan";
  $("#me-renew").textContent = p?.owner ? "Free full access" : p?.renews ? `${p.manual ? "Paid through" : "Renews"} ${new Date(p.renews).toLocaleDateString()}` : "";
  $("#billing").hidden = !p || p.owner;
  $("#plan-note").textContent = p
    ? `Your plan: ${p.clipsPerStream} clips per stream, scans up to ${p.maxMinutes >= 60 ? p.maxMinutes / 60 + " hours" : p.maxMinutes + " minutes"}, ${p.resolution}p.`
    : me.order
      ? `Your order ${me.order.code} for $${me.order.amount} is waiting for payment to be matched. ${me.order.method === "cashapp" ? `Send it on Cash App to ${me.order.pay.to}` : me.order.method === "zelle" ? `Send it by Zelle to ${me.order.pay.to}` : "Pay it on hsw365.net"} with ${me.order.code} in the note.`
      : "Your plan is not active. Pick a plan to keep clipping.";
  $("#billing").hidden = !p || p.owner || p.manual;
  loadOwnerOrders();
  renderJobs(me.jobs || []);
  if ((me.jobs || []).some((j) => j.status === "queued" || j.status === "processing")) schedulePoll();
}

function renderJobs(jobs) {
  const box = $("#jobs");
  if (!jobs.length) { box.innerHTML = '<div class="empty">Your clips show up here. Paste a stream link at the top to start.</div>'; return; }
  const existing = new Map($$(".job", box).map((n) => [n.dataset.id, n]));
  const frag = document.createDocumentFragment();
  jobs.forEach((j) => {
    const old = existing.get(j.id);
    if (old && old.dataset.sig === sig(j)) frag.appendChild(old);
    else { const t = document.createElement("template"); t.innerHTML = jobCard(j).trim(); frag.appendChild(t.content.firstChild); }
  });
  box.replaceChildren(frag);
}
const sig = (j) => [j.status, j.progress, j.error, j.position, (j.clips || []).length, j.source_title].join("|");

function jobCard(j) {
  const title = j.source_title || j.source_url.replace(/^upload:/, "Uploaded: ").replace(/^https?:\/\/(www\.)?/, "");
  const live = j.status === "queued" || j.status === "processing";
  const label = { done: "Ready", failed: "Failed", processing: "Working", queued: "In line" }[j.status] || j.status;
  let body = "";
  if (live) {
    const where = j.status === "queued" && j.position > 1 ? `Number ${j.position} in line. ` : "";
    body = `<div class="bar"><i></i></div><p class="job-msg">${esc(where + (j.progress || "Waiting to start"))}</p>` + gallery(j);
  } else if (j.status === "failed") body = `<p class="job-msg err">${esc(j.error || "This one did not finish.")}</p>` + gallery(j);
  else body = gallery(j);
  return `<article class="job" data-id="${esc(j.id)}" data-sig="${esc(sig(j))}">
    <div class="job-head"><div><b>${esc(title)}</b><span>${ago(j.created_at)}${(j.clips || []).length ? ` · ${(j.clips || []).length} clips` : ""}</span></div>
    <span class="state ${esc(j.status)}">${label}</span></div>${body}</article>`;
}
function gallery(j) {
  if (!(j.clips || []).length) return "";
  return `<div class="gallery">${(j.clips || []).map((c, k) => `
      <div class="kc">
        <video src="${esc(c.url)}#t=0.5" preload="metadata" controls playsinline></video>
        <div class="kc-b"><b>${esc(c.title)}</b><span>${clock(c.start)} to ${clock(c.end)}</span>
          <div class="kc-a"><a class="btn btn-sun" href="${esc(c.url)}" download="${esc(fileName(c.title, k))}">Download</a>
          <button class="btn btn-ghost" type="button" data-copy="${esc(c.caption || c.title)}">Caption</button>
          ${me?.plan?.owner && !(c.yt === "posted" && c.yt_url) ? `<button class="btn btn-ghost" type="button" data-share="${esc(j.id)}:${k}">${c.yt === "shared" ? "Post again" : "Post to YouTube"}</button>` : c.yt === "posted" && c.yt_url ? `<a class="btn btn-ghost" href="${esc(c.yt_url)}" target="_blank" rel="noopener">On YouTube</a>` : c.yt ? '<button class="btn btn-ghost" type="button" disabled>Queued for YouTube</button>' : `<button class="btn btn-ghost" type="button" data-yt="${esc(j.id)}:${k}">Post to YouTube</button>`}</div>
        </div>
      </div>`).join("")}</div>`;
}
const fileName = (t, k) => `klipit-${String(k + 1).padStart(2, "0")}-${t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)}.mp4`;

// Owner: tap once to load the clip, tap again to hand it to YouTube (share sheet on phones, Studio on PC).
const ready = new Map();
async function ownerPost(btn) {
  const id = btn.dataset.share;
  const [jobId, index] = id.split(":");
  const got = ready.get(id);
  if (!got) {
    const label = btn.textContent;
    btn.disabled = true; btn.textContent = "Getting clip";
    try {
      const clip = me.jobs.find((j) => j.id === jobId).clips[Number(index)];
      const [copy, res] = await Promise.all([api("/api/yt/copy", { method: "POST", body: { jobId, index: Number(index) } }), fetch(clip.url)]);
      if (!res.ok) throw new Error("Clip did not load. Try again.");
      ready.set(id, { copy, file: new File([await res.blob()], fileName(clip.title, Number(index)), { type: "video/mp4" }) });
      btn.textContent = "Open YouTube"; btn.classList.replace("btn-ghost", "btn-sun");
    } catch (err) { btn.textContent = label; toast(err.message || "Could not load that clip"); }
    btn.disabled = false;
    return;
  }
  const { copy, file } = got;
  navigator.clipboard?.writeText(`${copy.title}\n\n${copy.description}`).catch(() => {});
  if (matchMedia("(pointer: coarse)").matches && navigator.canShare?.({ files: [file] })) {
    toast("Title copied. Pick YouTube, or Save Video and upload it in the app.");
    try { await navigator.share({ files: [file], title: copy.title }); }
    catch (err) { if (err.name !== "AbortError") toast("Share did not open. Use Download."); return; }
  } else {
    window.open("https://www.youtube.com/upload", "_blank", "noopener");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file); a.download = file.name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    toast("Clip downloaded and title copied. Drop it into YouTube.");
  }
  ready.delete(id);
  btn.textContent = "Post again"; btn.classList.replace("btn-sun", "btn-ghost");
  api("/api/yt/shared", { method: "POST", body: { jobId, index: Number(index) } }).catch(() => {});
}

$("#jobs").addEventListener("click", async (e) => {
  const s = e.target.closest("[data-share]");
  if (s) return ownerPost(s);
  const y = e.target.closest("[data-yt]");
  if (y) {
    if (!confirm("Post this clip to the HSW365MEDIA YouTube channel? It goes public with your clip, a link to Klipit and hsw365.net, and credit to the streamer. You confirm you have the right to share it.")) return;
    const [jobId, index] = y.dataset.yt.split(":");
    y.disabled = true;
    try { await api("/api/yt/submit", { method: "POST", body: { jobId, index: Number(index), consent: true } }); y.textContent = "Queued for YouTube"; toast("Queued. It posts to the HSW365MEDIA channel soon."); }
    catch (err) { y.disabled = false; toast(err.message || "Could not submit"); }
    return;
  }
  const b = e.target.closest("[data-copy]");
  if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.copy); toast("Caption copied"); }
  catch { toast("Copy did not work on this browser"); }
});

function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    if (!token) return;
    try {
      me = await api("/api/me"); render();
      if (me.jobs?.[0]?.status === "done" && !document.hasFocus()) document.title = "Clips ready | Klipit";
    } catch { schedulePoll(); }
  }, 4000);
}

// ---------- nav highlight ----------
const links = $$(".nav-links a, .dock a");
if ("IntersectionObserver" in window) {
  const io = new IntersectionObserver((es) => es.forEach((e) => {
    if (!e.isIntersecting) return;
    links.forEach((a) => a.classList.toggle("on", a.getAttribute("href") === "#" + e.target.id && !a.classList.contains("go")));
  }), { rootMargin: "-45% 0px -50% 0px" });
  ["top", "how", "library", "pricing", "faq"].forEach((id) => { const s = document.getElementById(id); if (s) io.observe(s); });
}

// ---------- owner PIN login (tab from owner-login.js) ----------
let ownerBusy = false;
async function ownerSignIn() {
  const ot = lsGet("hsw_owner");
  if (!ot || ownerBusy || (token && me?.plan?.owner)) return;
  ownerBusy = true;
  try {
    const r = await api("/api/auth/owner", { method: "POST", body: { token: ot } });
    token = r.token; lsSet(KEY, token);
    await loadMe(); toast("Owner signed in");
    resumePending();
  } catch (err) {
    if (/owner session ended/i.test(err.message)) { lsDel("hsw_owner"); window.hswOwner?.signOut(); }
    toast(err.message);
  }
  finally { ownerBusy = false; }
}
window.addEventListener("hsw-owner", (e) => { if (e.detail?.owner) ownerSignIn(); });
// PIN entry points inside the page (sign-in dialog, library gate).
document.addEventListener("click", (e) => {
  const a = e.target.closest?.("[data-owner-pin]");
  if (!a) return;
  e.preventDefault();
  const d = a.closest("dialog"); if (d?.open) closeDialog(d);
  window.hswOwner?.open();
});
// Saved owner session that was re-checked before this script ran.
window.HSW_OWNER_READY?.then((ok) => { if (ok && !(token && me?.plan?.owner)) ownerSignIn(); });

// ---------- return from Stripe ----------
(async function boot() {
  const q = new URLSearchParams(location.search);
  if (q.get("checkout") === "success" && q.get("session_id")) {
    history.replaceState(null, "", location.pathname + "#library");
    try {
      const r = await api("/api/auth/checkout", { method: "POST", body: { sessionId: q.get("session_id") } });
      token = r.token; lsSet(KEY, token);
      toast("You're in. Paste a stream to start.");
    } catch (err) { openAuth(err.message); }
  } else if (q.get("checkout") === "cancel") {
    history.replaceState(null, "", location.pathname + "#pricing");
    toast("Checkout canceled. Nothing was charged.");
  }
  await loadMe();
  resumePending();
})();
