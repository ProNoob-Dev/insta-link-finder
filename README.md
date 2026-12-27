# Seekho With Jai — Instagram DM product-link finder

Original service (configurable name/handle via `APP_NAME` / `IG_HANDLE`,
defaults **Seekho With Jai / @seekho_with_jai**). A user DMs a public
Instagram reel or post to the account; the service identifies the products in
it and replies in DM with direct retailer links, labelled **exact match** or
**similar**, plus a result page with every link grouped by retailer.

Retailers: Amazon.in, Flipkart, Meesho, Shopsy, Myntra, AJIO, Nykaa,
Tata CLiQ, Snapdeal, JioMart, Croma, Reliance Digital (subset/order via
`RETAILERS`). The DM shows the best few links (`DM_MAX_LINKS`, default 4);
the result page shows all of them with prices when extracted.

## How it works

1. Meta sends each DM to `POST /webhook` (signature-verified, fast ack,
   background processing, dedupe by message id, echoes ignored, per-sender
   rate limit).
2. Reel/post URLs are extracted from message text and from shared-media
   attachments (`share`, `reel`, `story_mention`).
3. The public media is resolved through the SaveReel worker (same resolver
   WA-BOT uses; `SAVEREEL_URL`), frames are extracted with ffmpeg, and the
   caption is captured.
4. Products are identified by any OpenAI-compatible vision model
   (`VISION_*` env). No key → caption-keyword fallback, low confidence and
   never labelled exact.
5. Direct product links come from web search (Serper or Brave key),
   filtered to real product pages on the retailer registry, link-checked
   (403/timeout = unknown, kept; 404/410 dropped), with title/price pulled
   from page meta when available and affiliate tags appended from env.
   No search key → clearly-labelled retailer **search** links, never fake
   direct links.
6. Reply is sent via the Instagram Graph API (Instagram Login route:
   `graph.instagram.com`). Results are cached in SQLite by shortcode
   (`CACHE_TTL_HOURS`).

Pages: `/` test page (paste a reel URL), `/r/{id}` result page,
`/privacy`, `/terms`, `/data-deletion`, `/health`.

## Run locally

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
cp .env.example .env   # fill what you have; everything degrades gracefully
.venv/bin/uvicorn app:app --port 8000
.venv/bin/python -m unittest discover -s tests
```

## Setup checklist (Meta side — Jaikishan's steps)

1. **Professional account**: ✅ done — @seekho_with_jai is already a
   Professional, public account (confirmed 28 Dec 2026). Personal accounts
   cannot use the messaging API, so keep it professional.
2. **Allow message access**: Instagram app → Settings → Messages and story
   replies → allow access to messages for connected tools/apps.
3. **Meta developer app**: developers.facebook.com → Create app → add the
   **Instagram** product with **Instagram Login** setup.
4. **Permissions**: `instagram_business_basic` and
   `instagram_business_manage_messages`.
5. **Privacy policy URL** in app settings: `https://<your-domain>/privacy`
   (also set the data-deletion URL to `/data-deletion`).
6. **Webhook**: in the app's Instagram webhook settings set callback URL
   `https://<your-domain>/webhook`, verify token = your
   `WEBHOOK_VERIFY_TOKEN`, and subscribe to the **messages** field. Then
   subscribe the account itself via the API
   (`POST /{ig-user-id}/subscribed_apps` with `subscribed_fields=messages`)
   — dashboard config alone is not enough.
7. **Access token**: generate a long-lived Instagram user token for
   @seekho_with_jai in the app dashboard (Instagram → API setup). Long-lived
   tokens last ~60 days and must be refreshed before expiry
   (`GET graph.instagram.com/refresh_access_token`). Put it in
   `IG_ACCESS_TOKEN`; `IG_USER_ID` can stay `me`. App secret goes in
   `IG_APP_SECRET` (used to verify webhook signatures).
8. **App Review + Business Verification**: required before the bot can
   reply to the **public**. Until approved (Advanced Access), only accounts
   with a role on the app (admins/testers) can trigger replies — enough to
   test end to end. Review needs a screencast of the full flow (use the `/`
   test page + a real DM from a tester account), a written use-case per
   permission, and the privacy URL above.
9. **24-hour window**: Instagram only allows automated replies within 24
   hours of the user's last message. This service always replies
   immediately to an incoming DM, so it stays inside the window; it never
   messages first.

## Deploy (Koyeb)

1. Push this folder to a GitHub repo (or deploy the Dockerfile directly).
2. Koyeb → Create service → GitHub/Dockerfile, port `8000`, health check
   path `/health`.
3. Set every env var from `.env.example` in Koyeb (secrets as secret env
   vars). Set `PUBLIC_BASE_URL` to the service URL so DM result links are
   absolute.
4. Note: Koyeb free instances have ephemeral disk — the SQLite cache resets
   on redeploy. That is fine (results regenerate); add a volume or external
   DB only if cache persistence starts to matter.
5. Point the Meta webhook (step 6 above) at the Koyeb URL and verify.

## What Jaikishan must supply

- Message access allowed for connected tools (account is already
  Professional + public, confirmed 28 Dec 2026).
- Meta app credentials via secure entry: app secret, webhook verify token
  (pick one), long-lived access token.
- A vision API key (`VISION_API_KEY`, any OpenAI-compatible provider) —
  without it, identification is caption-only and weak.
- A search API key (`SERPER_API_KEY` or `BRAVE_SEARCH_API_KEY`) — without
  it, replies contain labelled search links, not direct product links.
- Affiliate IDs per retailer (optional; links work without them).

## Honest limits

- Exact-match labelling is conservative: it needs high vision confidence,
  visible brand/model clues, and a retailer title that matches. Everything
  else is "similar".
- Private/deleted reels cannot be resolved; the user gets a friendly error
  DM.
- Retailer product-URL patterns and prices are best-effort; prices come
  from page meta and may be missing.
- Live DM flow is unproven until Meta credentials exist and a tester DM is
  sent; webhook handling is covered by tests with simulated payloads.

## Live deployment (Cloudflare Worker)

The production version runs as a free Cloudflare Worker in `worker/`:
**https://seekho-link-finder.genuinetvbackup.workers.dev**

- Gemini vision watches the reel frames to identify the product
  (Cloudflare Workers AI fallback), caption is only supporting evidence.
- Direct product pages are found across big and niche Indian stores,
  labelled exact/similar, cheapest first, with retailer logos and a
  professional result page (`/r/{id}`).
- DM replies use Instagram button cards with a text-link fallback.
- Secrets (`IG_ACCESS_TOKEN`, `IG_APP_SECRET`, `WEBHOOK_VERIFY_TOKEN`,
  `GEMINI_API_KEY`) live only as Worker secrets, never in this repo.

```bash
cd worker
npm test          # 32 tests
npx wrangler deploy
```
