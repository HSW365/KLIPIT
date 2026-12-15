# KLIPIT — by HSW365

Paste an authorized stream or VOD link → KLIPIT finds compelling moments and cuts ready-to-review vertical clips. Clip count and quality scale with the subscriber's plan.

**Stack:** Claude API + Stripe + Supabase, with Node/Express, yt-dlp and ffmpeg.

- **Frontend** — static landing, pricing and clipper (`/public`), served by the backend.
- **Backend** — Node/Express (`/server`): Stripe checkout + webhook, account and clip job API.
- **Engine** — reads available captions, Claude selects moments, yt-dlp downloads selected segments, and ffmpeg renders vertical clips.
- **Data** — Supabase subscribers, jobs and clip storage.

## Clipping workflow
1. Reads captions when available.
2. Claude selects moments based on the plan's clip allowance.
3. Downloads only the selected sections.
4. Renders vertical video with tier-based captions/watermark.
5. Uploads clips to Supabase for subscriber review and download.

Sources without captions are rejected; transcription is not currently included. Users must have permission or other legal rights to submit and publish the source. A clip should be reviewed for rights and platform rules before commercial distribution.

## Current subscription prices
These prices match `server/lib/tiers.js`. Confirm Stripe price IDs and live checkout before advertising.

| Plan | Monthly price | Clips/stream | Scan window | Quality |
|------|------:|------:|------:|------|
| Starter | $10/mo | 3 | 30 min | 720p, watermark |
| Pro | $20/mo | 15 | 120 min | 1080p, captions |
| Elite | $40/mo | 40 | 480 min | 1080p, captions |

## Setup
```bash
npm install
cp .env.example .env
```

1. **Supabase** — run `supabase/schema.sql`, then create the `klipit-clips` storage bucket with access settings appropriate for customer video privacy.
2. **Stripe** — set `STRIPE_SECRET_KEY`, then run `npm run stripe:setup`. Add the generated `STRIPE_PRICE_*` IDs to the environment.
3. **Stripe webhook** — configure `/api/webhook` for `checkout.session.completed`, `customer.subscription.updated`, and `customer.subscription.deleted`; set `STRIPE_WEBHOOK_SECRET`.
4. **Run** — `npm start`.

## Deploy
The Dockerfile installs ffmpeg, yt-dlp and fonts. Deploy the repository as a Render Web Service using `render.yaml`. Set `APP_URL` to the exact deployed URL and configure every required secret in Render. Video processing requires a paid instance with sufficient RAM/CPU.

## Auto-publisher
The current owner auto-publisher queues clips and publishes to configured YouTube, Facebook Page, Instagram, X and Reddit integrations. Subscriber publishing is opt-in per clip and is limited to YouTube in the current documented flow. `/api/health` reports configured platform status and the latest publishing tick. Set `AUTOPOST=off` to pause.

- YouTube API quota limits uploads; verify current quota and channel authorization.
- Do not claim TikTok, Snapchat, or any platform is connected unless the live integration and account authorization are verified.
- Reddit links must comply with each community's rules.

## Contact
HSW365 · hsw365media@gmail.com

KLIPIT is not affiliated with or endorsed by Rockstar Games or Take-Two. Users are responsible for rights to any source content they submit.