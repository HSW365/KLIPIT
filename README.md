# KLIPIT — by HSW365

Paste a GTA6 stream link → Klipit finds the viral moments and cuts ready-to-post vertical clips. Clip count and quality scale with the subscriber's plan.

**Stack (stripped to the essentials):** Claude API + Stripe. Nothing else. No ElevenLabs, no fal.ai, no SerpAPI.

- **Frontend** — static landing + pricing + clipper (`/public`), served by the backend.
- **Backend** — Node/Express (`/server`): Stripe checkout + webhook, clip job API.
- **Engine** — `yt-dlp` reads the stream captions, **Claude** picks the best 60–90s moments, `yt-dlp` pulls only those segments, `ffmpeg` renders them vertical (9:16) with captions/watermark by tier.
- **Data** — Supabase (subscribers, jobs, clip storage).

## How the clipping actually works
1. `yt-dlp` grabs the stream's captions only (no full download) — fast.
2. Claude reads the timestamped transcript and returns the top N moments (N = plan).
3. `yt-dlp --download-sections` pulls **only those seconds**, not the whole stream.
4. `ffmpeg` crops to vertical, burns captions/watermark per tier, exports MP4.
5. Clips upload to Supabase storage; the subscriber downloads them.

> Because it works off captions + segment downloads, it never has to download a 6-hour VOD. Streams **without captions** are rejected with a clear message (whisper transcription can be added later as an Elite feature).

## Plans (edit in `server/lib/tiers.js` — prices are placeholders, confirm before going live)
| Plan | Price | Clips/stream | Scan window | Quality |
|------|-------|--------------|-------------|---------|
| Starter | $9/mo | 3 | 30 min | 720p, watermark |
| Pro | $29/mo | 15 | 120 min | 1080p, captions |
| Elite | $79/mo | 40 | 480 min | 1080p, captions |

## Setup
```bash
npm install
cp .env.example .env      # fill in keys
```

1. **Supabase** — run `supabase/schema.sql`, then create a **public** storage bucket named `klipit-clips`.
2. **Stripe** — put your `STRIPE_SECRET_KEY` in `.env`, confirm prices in `tiers.js`, then:
   ```bash
   npm run stripe:setup      # creates products/prices, prints the STRIPE_PRICE_* lines
   ```
   Paste those into `.env`.
3. **Stripe webhook** — point a webhook at `https://<your-app>/api/webhook` for events
   `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`.
   Put the signing secret in `STRIPE_WEBHOOK_SECRET`.
4. **Run**
   ```bash
   npm start                 # http://localhost:3000
   ```

## Deploy (Render, Docker)
The `Dockerfile` installs ffmpeg + yt-dlp + fonts. Push to GitHub, create a Render **Web Service** from the repo (`render.yaml` is included), set the env vars, deploy. Set `APP_URL` to the Render URL.

> Video processing needs real RAM/CPU — the Render **Starter** plan, not free. Free tier will time out and spin down mid-job.

## Contact
HSW365 · info@hsw365.net

Not affiliated with or endorsed by Rockstar Games / Take-Two. Users are responsible for the rights to any stream they submit.

## Auto-publisher

When an HSW365 owner job finishes, every clip is queued and posted (best first) to every platform whose
credentials are set: YouTube (HSW365MEDIA), Facebook Page, Instagram Reels, X, Reddit. Pace: `AUTOPOST_PER_DAY`
(default 3) with `AUTOPOST_GAP_MIN` minutes between posts. Subscriber "Post to YouTube" opt-ins go to YouTube only.
`/api/health` shows which platforms are connected and what the last tick did. Set `AUTOPOST=off` to pause.

- YouTube: default API quota allows about 6 uploads/day (1,600 units each of 10,000).
- Snapchat: no public posting API exists for regular accounts, so it cannot be automated.
- Reddit: posts the YouTube link to the subs in `REDDIT_SUBS`; keep that list to subs that allow clip links.

## Kick live autopilot and bounty workflow

KLIPIT monitors approved Kick channels around the clock on an always-on Render service. Create a developer app at https://docs.kick.com/ and set KICK_CLIENT_ID, KICK_CLIENT_SECRET and KICK_APPROVED_CHANNELS (comma-separated channel slugs) in the server environment, never GitHub. Only add creators whose documented permission covers capture, public storage, editing and intended distribution, including third-party audio and media. The existing clip bucket is public; do not enqueue private recordings.

The worker checks official channel metadata, captures one bounded live segment at a time using normal yt-dlp extraction and FFmpeg, hands it to the existing Whisper/Claude/vertical rendering queue, and deduplicates stream time windows. Default: 10-minute checks, five-minute capture, one clip job at a time. If access is refused, it stops that capture; upload an authorized creator-provided recording instead. This is sampled capture, not continuous recording of every stream. Owner-authenticated GET /api/owner/kick provides channel status; public health shows general status.

Clips are held by default; KICK_AUTO_YOUTUBE=on opts in to the credited YouTube publishing queue for approved channels only. KICK_AUTOPILOT=off stops future captures. A running capture may complete. Restarted live recordings are not retried as URLs. There is no invented Kick upload or purchase endpoint.

### Earn from Kick
- Check https://bounties.kick.com/ for active campaigns, eligibility, rules, deadlines and required clip type. Some require native Kick clip links, not MP4s; submit using Kick's own clipping/submission functionality. Do not submit generated clips when forbidden.
- Package authorized clips with creator credit, source link, timestamps, permission record, and campaign rules. Offer paid editing or pitch a negotiated clipping partnership. Do not represent that Kick will buy clips or guarantee payment.
- See https://help.kick.com/en/articles/11744042-guide-to-kick-bounties and https://kick.com/terms-of-service.

### Activation checklist
1. Confirm approved channels and rights; configure credentials securely in Render.
2. Deploy and check /api/health; sign in as owner and check /api/owner/kick after the first poll.
3. Test one authorized live stream, verify MP4 and creator credit, then opt in to YouTube publishing if permitted. If extraction fails, do not bypass access restrictions.
