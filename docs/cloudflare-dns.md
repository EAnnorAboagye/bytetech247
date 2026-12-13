# Cloudflare DNS & custom domain (guided)

The Worker is named `bytetech247`. `wrangler.toml` sets `workers_dev = false`, so **`bytetech247.workers.dev` is not published**. The only public entry is the custom domain `bytetech247.com`, bound under Workers → Domains & Routes.

If you connected GitHub under **Settings → Builds**, also read [`cloudflare-workers-builds.md`](./cloudflare-workers-builds.md) for build/deploy commands and how to avoid double deploys with GitHub Actions.

If `dig bytetech247.com A` (or AAAA/CNAME) returns nothing while NS still points at Cloudflare, the Worker can be healthy and the site still unreachable. Fix that with the steps below.

## 1. Confirm the Worker exists

1. Open [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages**.
2. Open the Worker named **`bytetech247`**.
3. Confirm the latest deployment matches the GitHub `main` deploy (CI job “Deploy to Cloudflare Workers”).

## 2. Attach the custom domain

1. On that Worker → **Settings** → **Domains & Routes** (wording may be **Triggers** → **Custom Domains** on older UI).
2. **Add** → **Custom Domain** → enter `bytetech247.com`.
3. Optionally add `www.bytetech247.com` and redirect www → apex (or the reverse) so you have one canonical host matching `siteConfig.url` (`https://bytetech247.com`).
4. Save. Cloudflare should create the DNS records for you when the zone is on this account.

## 3. Verify DNS records

In **Websites** → `bytetech247.com` → **DNS** → **Records**, you should see something like:

| Type             | Name  | Content / target                   | Proxy                  |
| ---------------- | ----- | ---------------------------------- | ---------------------- |
| AAAA or CNAME    | `@`   | Worker target Cloudflare created   | Proxied (orange cloud) |
| CNAME (optional) | `www` | `bytetech247.com` or Worker target | Proxied                |

Check from your machine:

```sh
dig bytetech247.com A +short
dig bytetech247.com AAAA +short
dig bytetech247.com NS +short
curl -fsS https://bytetech247.com/api/health
```

Expected health JSON includes `"ok":true`. If dig is empty, the domain is still not wired.

## 4. Required Worker secrets

After the domain resolves, confirm secrets (Dashboard → Worker → Settings → Variables / Secrets, or CLI):

```sh
npx wrangler secret put CSP_NONCE_SECRET
npx wrangler secret put LEMON_SQUEEZY_API_KEY
npx wrangler secret put LEMON_SQUEEZY_WEBHOOK_SECRET
# Optional — only if using /admin Decap CMS login
npx wrangler secret put GITHUB_OAUTH_CLIENT_ID
npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET
```

`GET /api/health` reports which of these are set as booleans (never values).

## 5. Do not flip `workers_dev` back on casually

`workers_dev = false` avoids a second live copy at `*.workers.dev` that would duplicate content vs the canonical host. Prefer fixing Domains & Routes. Only enable `workers_dev` temporarily for emergency debugging, then turn it off again.

## 6. CI will fail deploy if the public URL is dead

The deploy job curls `https://bytetech247.com/api/health` after `wrangler deploy`. A green build with a red deploy means the Worker uploaded but DNS/custom domain still needs step 2–3.
