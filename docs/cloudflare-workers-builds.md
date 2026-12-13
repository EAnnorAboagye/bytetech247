# Cloudflare Workers Builds (GitHub)

Use this when you connect **EAnnorAboagye/bytetech247** under **Workers & Pages → bytetech247 → Settings → Builds**. This is the Cloudflare-native CI path (separate from GitHub Actions in `.github/workflows/ci.yml`).

## Connect the repo to the existing Worker

1. [Workers & Pages](https://dash.cloudflare.com/) → open Worker **`bytetech247`** (name must match `wrangler.toml` `name = "bytetech247"`).
2. **Settings** → **Builds** → **Connect** → GitHub → **EAnnorAboagye/bytetech247**.
3. Production branch: **`main`**.

Do **not** create a **Pages** project for this repo. Deploy target is a **Worker** with static assets (`wrangler.toml` `[assets]`).

## Build settings (copy/paste)

| Setting         | Value                                                            |
| --------------- | ---------------------------------------------------------------- |
| Root directory  | _(empty — repo root)_                                            |
| Build command   | `npm ci && NODE_OPTIONS=--max-old-space-size=6144 npm run build` |
| Deploy command  | `npx wrangler deploy`                                            |
| Preview command | `npx wrangler versions upload` _(or default preview)_            |

`npm run build` runs `astro build` and Pagefind (`package.json`). The deploy step uploads `./dist` via the `[assets]` binding.

## Custom domain (required)

`workers_dev = false` — there is no public `*.workers.dev` URL. After the first successful build:

1. Same Worker → **Settings** → **Domains & Routes** → add **`bytetech247.com`**.
2. Follow [`cloudflare-dns.md`](./cloudflare-dns.md) to verify DNS.

## Worker secrets (dashboard or CLI)

Set on Worker **bytetech247** (not in git):

| Secret                                                  | Required                                                                     |
| ------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `CSP_NONCE_SECRET`                                      | Strongly recommended (CSP nonces; site still serves without it after PR #24) |
| `LEMON_SQUEEZY_API_KEY`                                 | If MCP paid checkout is enabled                                              |
| `LEMON_SQUEEZY_WEBHOOK_SECRET`                          | If using Lemon webhooks                                                      |
| `GITHUB_OAUTH_CLIENT_ID` / `GITHUB_OAUTH_CLIENT_SECRET` | Only for `/admin` Decap CMS                                                  |

Plain vars already in `wrangler.toml`: `LEMON_SQUEEZY_STORE_ID`, `LEMON_SQUEEZY_VARIANT_ID`.

## Avoid double deploys

This repo also deploys from **GitHub Actions** on push to `main` when `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets are set.

Pick **one** primary deploy path:

- **Cloudflare Builds only** — disable or remove the `deploy` job in `.github/workflows/ci.yml`, keep build/lint/test on GitHub Actions if you want.
- **GitHub Actions only** — do not connect Builds, or disconnect the repo under Worker → Builds.

Running both on every `main` push deploys twice (usually harmless but wastes time).

## Verify after setup

```sh
curl -fsS https://bytetech247.com/api/health
```

After merging [PR #24](https://github.com/EAnnorAboagye/bytetech247/pull/24), health returns JSON with `"ok":true`. Before that merge, check the homepage:

```sh
curl -fsSI https://bytetech247.com/ | head
```
