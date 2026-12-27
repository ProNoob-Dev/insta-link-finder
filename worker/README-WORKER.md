# Seekho With Jai — DM product-link finder (free Cloudflare Worker)

JavaScript rewrite of `../app.py` for the Cloudflare **free plan**
(chosen 28 Dec 2026 over $5/month Containers). Branding defaults to
**Seekho With Jai / @seekho_with_jai** (`APP_NAME` / `IG_HANDLE` vars).

Flow: user DMs a public reel/post to @seekho_with_jai → Meta webhook →
SaveReel resolves caption + cover image → vision model identifies products
from cover + caption → web search filtered to 12 retailer product pages
(Amazon.in, Flipkart, Meesho, Shopsy, Myntra, AJIO, Nykaa, Tata CLiQ,
Snapdeal, JioMart, Croma, Reliance Digital) → DM reply with best 4 links
labelled exact/similar + result page `/r/{id}` with all links.

## Differences from the Python version

- **No ffmpeg frames.** Workers can't run subprocesses, so identification
  uses the reel **cover/thumbnail + caption** only. Accuracy is weaker,
  especially when the product appears mid-video but not on the cover.
  If the resolver returns no cover image, the vision model gets caption only.
- **KV instead of SQLite** (`RESULTS` binding): result cache by shortcode
  (72h TTL), message-id dedupe (24h), hourly per-sender rate counters.
  KV is eventually consistent, so dedupe/rate limits are best-effort.
- **No product-page scraping for prices** (CPU budget): price comes from
  the search snippet when present, else blank. Link check is a parallel
  HEAD with 3s timeout; 404/410 dropped, 403/timeout kept as unknown.
- Same honest fallbacks: no vision key → caption keywords, low confidence,
  never "exact"; no search key → clearly-labelled retailer **search**
  links, never fake direct links.

## Free-plan limits (honest)

- **10ms CPU per request** on Workers Free (network waiting is free).
  This code keeps CPU work tiny; all heavy lifting is `fetch` calls.
- **100k requests/day** free. Webhook + result pages are far below that
  until the account grows a lot.
- **KV free quotas**: 1 GB storage, 100k reads/day, **1k writes/day**,
  1k deletes/day. Each new reel writes 1 result + 1 dedupe + 1 rate key,
  so roughly a few hundred fresh DMs/day fit free. Cache hits only read.
- URL is `https://seekho-link-finder.<your-subdomain>.workers.dev`
  (custom domain needs a domain on Cloudflare; optional).
- Secrets are set with `wrangler secret put`, never in `wrangler.toml`.

## Deploy steps

1. Connect Cloudflare in Muse (or `npx wrangler login` locally).
2. Create the KV namespace and paste its id into `wrangler.toml`:
   ```bash
   cd worker
   npx wrangler kv namespace create RESULTS
   ```
3. Set secrets (only the ones you have; everything degrades gracefully):
   ```bash
   npx wrangler secret put IG_ACCESS_TOKEN
   npx wrangler secret put IG_APP_SECRET
   npx wrangler secret put WEBHOOK_VERIFY_TOKEN   # pick any random string
   npx wrangler secret put VISION_API_KEY         # any OpenAI-compatible provider
   npx wrangler secret put SERPER_API_KEY         # or BRAVE_SEARCH_API_KEY
   ```
4. Deploy: `npx wrangler deploy`. Note the `workers.dev` URL; optionally
   set it as `PUBLIC_BASE_URL` in `wrangler.toml` and redeploy.
5. Local dev: copy `.dev.vars.example` to `.dev.vars`, `npx wrangler dev`.
   Tests (no Cloudflare needed): `npm test`.

## Meta webhook setup

Same as the Python README checklist; short version:

1. @seekho_with_jai is already **Professional + public** ✅. In Instagram
   settings, allow message access for connected tools/apps.
2. developers.facebook.com → Create app → add **Instagram** product with
   **Instagram Login**; permissions `instagram_business_basic` +
   `instagram_business_manage_messages`.
3. Privacy policy URL: `https://<worker-url>/privacy`,
   data-deletion URL: `https://<worker-url>/data-deletion`.
4. Webhook callback: `https://<worker-url>/webhook`, verify token = your
   `WEBHOOK_VERIFY_TOKEN` secret, subscribe to the **messages** field.
   Then subscribe the account via API
   (`POST /{ig-user-id}/subscribed_apps`, `subscribed_fields=messages`) —
   dashboard config alone is not enough.
5. Generate the long-lived Instagram token in the app dashboard
   (~60-day life; refresh before expiry) → `IG_ACCESS_TOKEN` secret.
   App secret → `IG_APP_SECRET` secret.
6. **App Review + Business Verification** before public users can trigger
   replies; until then only app-role accounts (admins/testers) work.
   Screencast: `/` test page + a tester DM.
7. Replies always go out immediately, inside Instagram's 24-hour window;
   the bot never messages first.

## What Jaikishan must supply

- Cloudflare account connected (deploy + KV creation).
- Meta app credentials via secure entry: app secret, verify token,
  long-lived access token.
- Vision API key (without it: caption-only, weak).
- Serper or Brave search key (without it: labelled search links only).
- Affiliate IDs per retailer (optional; vars in `wrangler.toml`).

Live DM flow stays unproven until Meta credentials exist and a tester DM
is sent; webhook handling is covered by tests with simulated payloads,
and the resolver path was smoke-tested against a real public reel.
