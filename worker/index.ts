// build-spec.md Phase 11: route branches inside the one deployed Worker's
// fetch() handler, falling through to static-asset serving for every
// route not explicitly listed here — not a fleet of separate Workers,
// not Cloudflare Pages Functions.
//
// This file is intentionally separate from the Astro build (the project
// stays output: 'static' — see astro.config.mjs) rather than adding the
// @astrojs/cloudflare SSR adapter, matching the spec's "thin edge
// backend" model: article content is always static HTML from `env.ASSETS`,
// never rendered per-request.

import { CATEGORY_SLUGS, MCP_CHECK_FREE_MODE, siteConfig } from "../src/config";
import {
  classifyCompatibility,
  type CompatibilityReport,
} from "../src/lib/mcp-compatibility-data";
import { probeMcpServer } from "./lib/mcp-probe";
import { createCheckout, verifyWebhookSignature } from "./lib/lemon-squeezy";

export interface Env {
  ASSETS: Fetcher;
  COUNTERS_KV: KVNamespace;
  SESSION_KV: KVNamespace;
  // Set once via `wrangler secret put CSP_NONCE_SECRET` — never committed.
  // See deriveNonce() below for what it's used for. Optional at the type
  // level so a missing secret cannot take the whole site down: fetch()
  // falls through to serving ASSETS without a nonce CSP (build-spec.md
  // cross-cutting rule — Worker/KV hiccups must not kill article HTML).
  CSP_NONCE_SECRET?: string;
  // MCP Compatibility Checker payment integration (worker/lib/lemon-squeezy.ts).
  // API key + webhook secret are real secrets (`wrangler secret put`); store/
  // variant IDs are plain [vars] in wrangler.toml — they identify which
  // product to check out, not sensitive on their own.
  LEMON_SQUEEZY_API_KEY: string;
  LEMON_SQUEEZY_WEBHOOK_SECRET: string;
  LEMON_SQUEEZY_STORE_ID: string;
  LEMON_SQUEEZY_VARIANT_ID: string;
  // Decap CMS GitHub login. Client id is public; secret is
  // `wrangler secret put GITHUB_OAUTH_CLIENT_SECRET`. Empty until set,
  // in which case /admin shows a setup message instead of a broken login.
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
}

// A real per-request-unique CSP nonce would need every HTML response
// marked uncacheable, throwing away the edge caching this site relies on
// today (confirmed live: bytetech247.com HTML responses come back
// `cf-cache-status: HIT`). Deriving the nonce from a secret + a time
// bucket instead means every request within the same window — cached or
// freshly computed — agrees on the same value, so caching keeps working
// unmodified while the nonce still rotates periodically rather than
// staying fixed forever the way the old hash-based CSP did.
//
// Was 5 minutes; widened to 60 after a live-confirmed gap (2026-08-15):
// the CSP header is only ever re-read by the browser on a real top-level
// navigation, but Astro's <ClientRouter /> serves most in-site link
// clicks as a client-side soft-navigation (a fetch() + DOM swap, no new
// navigation), which never applies the freshly-fetched response's own
// CSP header to the already-live document. A visitor who stays on the
// site past one rotation and then triggers a soft-navigation ends up
// with newly-inserted HTML stamped with a *different* nonce than the one
// the browser is still actually enforcing — confirmed live by loading
// the homepage, waiting past a 5-minute boundary, then clicking an
// in-page link and diffing the enforced vs. newly-fetched nonce values.
// A 5-minute window made that mismatch common on any real browsing
// session; 60 minutes doesn't eliminate the structural gap (only a
// server-driven hard-reload-on-mismatch or abandoning nonce rotation
// entirely would), but makes crossing it during a normal visit rare
// while still rotating far more often than the old permanent hash-based
// policy did.
const NONCE_WINDOW_MS = 60 * 60 * 1000;

async function deriveNonce(secret: string): Promise<string> {
  const bucket = Math.floor(Date.now() / NONCE_WINDOW_MS);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(String(bucket)),
  );
  // base64url, no padding — '+', '/', '=' aren't valid inside a CSP
  // nonce-source token unquoted from the header's perspective, and this
  // is also going straight into an HTML attribute value.
  return btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")
    .slice(0, 32);
}

// Google's own Publisher Tag docs are explicit that GPT/AdSense's
// ad-serving domains "change over time" and don't support a static
// host-allowlist CSP — they recommend nonce + 'strict-dynamic' instead
// (developers.google.com/publisher-tag/guides/content-security-policy).
// frame-src/img-src/connect-src widen to `https:` for the same reason:
// ad creatives, iframes, and measurement beacons span far more
// Google/ad-tech domains than can be safely enumerated (the exact
// mistake that made the old hash-based script-src go stale twice
// already, both times for the same Cloudflare beacon script — see git
// history). The actual XSS protection stays in script-src's nonce +
// strict-dynamic, which still blocks arbitrary injected script
// execution; widening the other directives only affects what ad
// *content* is allowed to render, a much lower-severity concern.
// require-trusted-types-for is left in place untouched — the
// pass-through `default` Trusted Types policy already registered in
// BaseLayout.astro (`createHTML: (html) => html`, etc.) accepts any
// unqualified sink usage, which is exactly what AdSense's internal
// script injection will hit, the same way it already transparently
// covers Astro's own ClientRouter today.
function cspFor(nonce: string): string {
  return [
    `default-src 'self'`,
    `script-src 'nonce-${nonce}' 'strict-dynamic' 'unsafe-inline' https: http:`,
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' https: data:`,
    `font-src 'self'`,
    `frame-src https:`,
    `connect-src 'self' https:`,
    `frame-ancestors 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
    `object-src 'none'`,
    `require-trusted-types-for 'script'`,
    `upgrade-insecure-requests`,
  ].join("; ");
}

// Tags every <script> element in an HTML response with the current
// nonce (first-party scripts and the AdSense loader alike — whichever
// file they came from) and sets the matching Content-Security-Policy
// header. No-ops for non-HTML responses (the /api/counter JSON
// response, the markdown-alternate branch, etc.).
function applyCsp(response: Response, nonce: string): Response {
  if (!response.headers.get("Content-Type")?.includes("text/html")) {
    return response;
  }
  const rewritten = new HTMLRewriter()
    .on("script", {
      element(el) {
        el.setAttribute("nonce", nonce);
      },
    })
    .transform(response);
  const headers = new Headers(rewritten.headers);
  headers.set("Content-Security-Policy", cspFor(nonce));
  return new Response(rewritten.body, {
    status: rewritten.status,
    statusText: rewritten.statusText,
    headers,
  });
}

// Sitewide preference declaration (contentsignals.org / draft-romm-aipref-
// contentsignals), delivered only as a response header now — it used to be
// echoed in public/robots.txt too, but Google added `content-signal` to its
// documented list of unsupported robots.txt directives in April 2026, which
// made Search Console's robots.txt report flag that line as an error, so it
// was removed from robots.txt (2026-08-05). This header is unaffected:
// Search Console's robots.txt report only parses the robots.txt file, not
// response headers on other pages, and this is exactly how Cloudflare's own
// "Markdown for Agents" feature echoes it (confirmed against a live example
// response from their docs).
const CONTENT_SIGNAL = "search=yes, ai-input=yes, ai-train=yes";

const ARTICLE_PATH = /^\/([a-z-]+)\/([a-z0-9-]+)\/?$/;

// Every real static-asset extension this site actually serves (public/,
// generated /_astro/ build output, and the dynamic .xml/.txt/.md routes) —
// an explicit allowlist, not a generic "ends in a dot plus alphanumerics"
// heuristic. That generic version matched a real, publishable slug shape
// on this exact site: a post about a specific version, e.g.
// /dev-tools/upgrade-to-python-3.12, has ".12" as its last dot-suffix and
// would have silently skipped the trailing-slash redirect below —
// un-fixing the exact duplicate-content problem the redirect exists for,
// for any slug that happens to end in a version number.
const STATIC_ASSET_EXTENSION =
  /\.(xml|txt|md|png|jpe?g|webp|avif|svg|ico|css|js|json|ya?ml|woff2?|ttf)$/i;

// Every HTML page that has a real, already-published markdown counterpart
// — the homepage's is the sitewide llms.txt index (src/pages/llms.txt.ts),
// every article's is its own [category]/[slug].md route (src/pages/
// [category]/[slug].md.ts). Deliberately does NOT invent an alternate for
// category/tag index pages, which have no markdown export to point to.
export function resolveMarkdownAlternate(
  pathname: string,
): { path: string; type: string } | null {
  if (pathname === "/") {
    return { path: "/llms.txt", type: "text/plain" };
  }
  const match = pathname.match(ARTICLE_PATH);
  if (match) {
    const [, category, slug] = match;
    if ((CATEGORY_SLUGS as readonly string[]).includes(category)) {
      return { path: `/${category}/${slug}.md`, type: "text/markdown" };
    }
  }
  return null;
}

// Minimal RFC 7231 §5.3.2 Accept-header comparison: true only when the
// client names text/markdown with a q-value at or above text/html's (both
// default to q=1 when present with no q param, 0 when absent). Real
// browsers never send text/markdown at all, so this never fires for
// ordinary visitors — only for a client that explicitly asked for it.
export function prefersMarkdown(request: Request): boolean {
  const accept = request.headers.get("Accept");
  if (!accept) return false;

  const qualityOf = (mediaType: string): number => {
    for (const part of accept.split(",")) {
      const [range, ...params] = part
        .trim()
        .split(";")
        .map((s) => s.trim());
      if (range === mediaType) {
        const qParam = params.find((p) => p.startsWith("q="));
        const q = qParam ? Number.parseFloat(qParam.slice(2)) : 1;
        return Number.isNaN(q) ? 1 : q;
      }
    }
    return 0;
  };

  const markdownQ = qualityOf("text/markdown");
  if (markdownQ <= 0) return false;
  return markdownQ >= qualityOf("text/html");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/health" && request.method === "GET") {
      return handleHealth(env);
    }

    if (url.pathname === "/api/auth" && request.method === "GET") {
      return handleCmsAuth(request, env);
    }
    if (url.pathname === "/api/auth/callback" && request.method === "GET") {
      return handleCmsAuthCallback(request, env);
    }

    if (url.pathname === "/api/counter" && request.method === "POST") {
      return handleCounter(request, env);
    }

    if (url.pathname === "/api/mcp-check/start" && request.method === "POST") {
      return handleMcpCheckStart(request, env);
    }

    if (
      url.pathname === "/api/lemon-squeezy-webhook" &&
      request.method === "POST"
    ) {
      return handleLemonSqueezyWebhook(request, env);
    }

    if (url.pathname === "/api/mcp-check/status" && request.method === "GET") {
      return handleMcpCheckStatus(request, env);
    }

    if (
      url.pathname === "/api/mcp-check/recheck" &&
      request.method === "POST"
    ) {
      return handleMcpCheckRecheck(request, env);
    }

    // Computed once per request, reused at every HTML return point below
    // so a single response never mixes two different nonce values. When
    // the secret is unset, skip CSP rewriting rather than crashing —
    // articles must still load (see Env.CSP_NONCE_SECRET comment).
    const nonce = env.CSP_NONCE_SECRET
      ? await deriveNonce(env.CSP_NONCE_SECRET)
      : null;

    // Not yet implemented — falling through to static assets is the
    // correct behavior for both until they're built, not an error:
    //
    // - `/api/og/[slug]` (Satori-generated per-post OG image, cached at
    //   the edge after first render, purged only on content change). No
    //   post is missing an OG image in the meantime — BaseLayout already
    //   falls back to `siteConfig.defaultOgImage` for every page.
    // - `/go/[slug]` (affiliate redirect + KV click logging, Phase 14).
    //   Not built because no affiliate links exist yet — see
    //   /affiliate-disclosure/. Build this when that changes, not
    //   speculatively ahead of it.

    const alternate = resolveMarkdownAlternate(url.pathname);

    // Real Accept-based content negotiation (RFC 9110 §12), not a
    // suffix-only route: an agent that sends `Accept: text/markdown` to
    // the *article URL itself* now gets the markdown representation of
    // that same URL, instead of needing to already know the separate
    // `.md` path. Cache-Control: no-store on this branch only — Cloudflare's
    // edge cache keys on URL alone by default and ignores Vary, so without
    // this a markdown response fetched here could get cached and then
    // served back to a plain-HTML browser request for the same URL (and
    // vice versa). The `.md`/`llms.txt` assets it fetches from are cheap,
    // edge-local Workers Static Assets — never an origin round trip — so
    // disabling caching on just this branch costs nothing.
    if (alternate && request.method === "GET" && prefersMarkdown(request)) {
      const markdownResponse = await env.ASSETS.fetch(
        new URL(alternate.path, url).toString(),
      );
      if (markdownResponse.ok) {
        const headers = new Headers(markdownResponse.headers);
        headers.set("Vary", "Accept");
        headers.set("Cache-Control", "private, no-store");
        headers.set("Content-Signal", CONTENT_SIGNAL);
        return new Response(markdownResponse.body, {
          status: markdownResponse.status,
          headers,
        });
      }
    }

    // Every internal link/canonical/sitemap URL this site generates carries
    // a trailing slash, but nothing previously enforced that at the edge —
    // a request that arrives without one (an old backlink, a manually typed
    // URL) still resolved fine via Astro's default trailingSlash "ignore"
    // mode, serving the same content at two different URLs with no
    // canonicalizing redirect between either, a latent duplicate-content
    // risk. Excludes /api/* (dynamic routes, never content pages), any
    // path whose last segment has a file extension (static assets —
    // .xml/.txt/.md/.png/... should never gain a trailing slash), and
    // non-GET/HEAD requests (a redirect response body isn't meaningful for
    // a state-changing request, and every /api/* route is POST/GET on an
    // exact path anyway).
    //
    // Deliberately placed *after* the markdown-negotiation branch above,
    // not before it: ARTICLE_PATH's own `\/?$` makes the trailing slash
    // optional specifically so an Accept: text/markdown request to an
    // article URL without one still gets a real markdown response.
    // Redirecting first — confirmed live in review — would intercept that
    // exact request shape with a bare 301 before content negotiation ever
    // ran, silently breaking it for any client that doesn't auto-follow
    // redirects (redirect: "manual" is common for scrapers/HEAD probes).
    if (
      (request.method === "GET" || request.method === "HEAD") &&
      !url.pathname.startsWith("/api/") &&
      // Pagefind's own build output (dist/pagefind/, generated by the
      // `pagefind --site dist` postbuild step — see CommandPalette.astro)
      // uses idiosyncratic extensions of its own (.pagefind, .pf_meta,
      // .pf_fragment, ...) that STATIC_ASSET_EXTENSION never tried to
      // enumerate. Confirmed live (2026-08-15): without this exclusion,
      // a request for /pagefind/wasm.en.pagefind got 301'd to
      // .../wasm.en.pagefind/ — a URL with no matching asset — which is
      // what broke search sitewide the moment this redirect shipped
      // (pagefind.js's own fetch calls don't expect a redirect there, and
      // whatever it received instead failed as "invalid gzip data").
      // Excluded wholesale, the same way /api/ already is, rather than
      // trying to keep pace with every extension Pagefind might ever use.
      !url.pathname.startsWith("/pagefind/") &&
      !url.pathname.endsWith("/") &&
      !STATIC_ASSET_EXTENSION.test(url.pathname)
    ) {
      const target = new URL(url);
      target.pathname = `${url.pathname}/`;
      return Response.redirect(target.toString(), 301);
    }

    const response = await env.ASSETS.fetch(request);

    // RFC 8288 Link response header, advertising the real markdown
    // alternate for agents that check headers before deciding whether to
    // fetch/parse the HTML body — only added where one genuinely exists.
    if (
      alternate &&
      response.headers.get("Content-Type")?.includes("text/html")
    ) {
      const headers = new Headers(response.headers);
      headers.append(
        "Link",
        `<${alternate.path}>; rel="alternate"; type="${alternate.type}"`,
      );
      headers.set("Content-Signal", CONTENT_SIGNAL);
      const existingVary = headers.get("Vary");
      headers.set("Vary", existingVary ? `${existingVary}, Accept` : "Accept");
      return maybeApplyCsp(
        new Response(response.body, {
          status: response.status,
          headers,
        }),
        nonce,
      );
    }

    return maybeApplyCsp(response, nonce);
  },
};

function maybeApplyCsp(
  response: Response,
  nonce: string | null,
): Response {
  return nonce ? applyCsp(response, nonce) : response;
}

/**
 * Liveness probe for the deployed Worker + custom-domain binding.
 * Returns 200 whenever this fetch handler ran — useful after deploy to
 * catch the failure mode where `wrangler deploy` succeeds but the public
 * hostname has no DNS / Domains & Routes binding (bytetech247.com had
 * Cloudflare NS with no A/AAAA/CNAME, and workers_dev=false, so the site
 * was unreachable while CI still went green). Booleans only for secrets —
 * never echo values.
 */
export function handleHealth(env: Env): Response {
  const body = {
    ok: true,
    service: "bytetech247",
    assets: Boolean(env.ASSETS),
    secrets: {
      cspNonce: Boolean(env.CSP_NONCE_SECRET),
      lemonApi: Boolean(env.LEMON_SQUEEZY_API_KEY),
      lemonWebhook: Boolean(env.LEMON_SQUEEZY_WEBHOOK_SECRET),
      githubOauth: Boolean(
        env.GITHUB_OAUTH_CLIENT_ID && env.GITHUB_OAUTH_CLIENT_SECRET,
      ),
    },
  };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

interface CounterPayload {
  slug?: string;
  kind?: "view" | "reaction";
}

// This site's browser-facing CSP already restricts fetch() to 'self'
// connect-src, so no legitimate first-party page can even attempt a
// cross-origin call here — this check exists for the requests the CSP
// can't see: a POST from curl, a script, or any page on a different
// origin, none of which are bound by *this site's* headers. A same-origin
// browser POST always sends an Origin header on a state-changing request
// (fetch/XHR), so the only requests this lets through without an Origin
// header are non-browser clients, which the rate limit below still bounds.
export function isAllowedOrigin(request: Request): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  return origin === siteConfig.url;
}

const RATE_LIMIT_WINDOW_SECONDS = 60;
const RATE_LIMIT_MAX_REQUESTS = 20;

/**
 * Fixed-window per-IP rate limit, bucketed by minute. Reuses COUNTERS_KV
 * (a dedicated key prefix per caller) rather than provisioning a new KV
 * namespace or a Durable Object just for this — reasonable for an
 * endpoint with no callers yet; revisit if real traffic ever needs
 * something stricter than "bounded", like Cloudflare's Rate Limiting
 * binding.
 *
 * Like handleCounter's own increment below, this read-then-write has a
 * race window under concurrent requests from the same IP within the same
 * window — a rate limit only needs to be approximately right to do its
 * job (bound abuse), unlike the view count itself, so that's an accepted
 * tradeoff here, not an oversight.
 *
 * `maxRequests`/`keyPrefix` default to the original counter-endpoint
 * values so the existing call site is unaffected; `/api/mcp-check/start`
 * passes a much lower ceiling under its own key prefix, since that
 * endpoint creates a real Lemon Squeezy checkout session per call — the
 * one dynamic route on this site that costs real money to abuse.
 */
export async function isRateLimited(
  env: Env,
  ip: string,
  maxRequests: number = RATE_LIMIT_MAX_REQUESTS,
  keyPrefix: string = "ratelimit",
): Promise<boolean> {
  const bucket = Math.floor(Date.now() / (RATE_LIMIT_WINDOW_SECONDS * 1000));
  const key = `${keyPrefix}:${ip}:${bucket}`;
  const current = Number((await env.COUNTERS_KV.get(key)) ?? "0");
  if (current >= maxRequests) return true;
  await env.COUNTERS_KV.put(key, String(current + 1), {
    // Outlives the window itself so a bucket that's already at the limit
    // doesn't briefly disappear (and reset to 0) before the next bucket
    // takes over.
    expirationTtl: RATE_LIMIT_WINDOW_SECONDS * 2,
  });
  return false;
}

/**
 * View/reaction counter endpoint. Expects the *client* to batch/debounce
 * and send one request per interval, not one per pageview (build-spec.md
 * Phase 11 — the free KV plan's 1,000 writes/day limit is easy to exceed
 * well before real scale otherwise). No client-side instrumentation calls
 * this yet — nothing in the UI displays a view count today (Trending is
 * Phase 13, post-launch), so wiring automatic pings ahead of a consumer
 * would just be unused network traffic. This endpoint exists so that
 * work can be added independently later without touching the Worker.
 *
 * The increment itself is a plain KV read-then-write, not an atomic op —
 * Workers KV has no compare-and-swap or native increment, so two requests
 * for the same slug/kind landing inside the same eventually-consistent
 * window can race and undercount by one. Acceptable for a display-only
 * view/reaction count; if a future consumer (e.g. Phase 13 Trending) ever
 * needs an exact count, that's a real argument for a Durable Object,
 * which actually can serialize writes — not something to fake with KV.
 */
async function handleCounter(request: Request, env: Env): Promise<Response> {
  if (!isAllowedOrigin(request)) {
    return new Response("Forbidden", { status: 403 });
  }

  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (await isRateLimited(env, ip)) {
    return new Response("Too Many Requests", { status: 429 });
  }

  let payload: CounterPayload;
  try {
    payload = await request.json();
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }

  const { slug, kind } = payload;
  if (!slug || (kind !== "view" && kind !== "reaction")) {
    return new Response(
      'Expected JSON body: { slug: string, kind: "view" | "reaction" }',
      { status: 400 },
    );
  }

  const key = `${kind}:${slug}`;
  const current = Number((await env.COUNTERS_KV.get(key)) ?? "0");
  await env.COUNTERS_KV.put(key, String(current + 1));

  return new Response(null, { status: 204 });
}

// MCP Compatibility Checker — payment-gated live probe (currently running
// free, see MCP_CHECK_FREE_MODE in src/config.ts — the state machine below
// is unchanged either way, only how a record reaches "paid" differs).
// Three routes, one SESSION_KV record per attempt keyed `mcpcheck:{token}`,
// moving through exactly three states: "pending" (checkout created, webhook
// not yet received) -> "paid" (webhook confirmed, or the free-mode bypass
// ran, probe not yet run) -> "done" (probe ran once, result cached). See
// the plan file for the full flow diagram and the accepted, documented
// low-severity race at the paid->done transition (two near-simultaneous
// status requests for the same token could both observe "paid" and run the
// probe twice — in paid mode, money has already changed hands by that
// point either way, so this is a wasted duplicate fetch, not a security or
// billing bug; in free mode it's simply a wasted duplicate fetch).

const MCP_CHECK_KEY_PREFIX = "mcpcheck:";
// A paid check isn't single-use anymore in the sense of "one probe ever" —
// the reader gets a bounded re-check window (see RECHECK_WINDOW_MS) to
// confirm a fix without paying twice. The KV TTL has to outlive that whole
// window, not just the original checkout+poll cycle, so it's set from the
// window itself with a small buffer rather than a separately-chosen number
// that could quietly fall short of it.
const RECHECK_WINDOW_HOURS = 60;
const RECHECK_WINDOW_MS = RECHECK_WINDOW_HOURS * 60 * 60 * 1000;
const MCP_CHECK_TTL_SECONDS = Math.ceil(RECHECK_WINDOW_MS / 1000) + 3600;
// Far tighter than the counter endpoint's default 20/60s — this is the
// only route on the site that creates a real, billable Lemon Squeezy
// checkout session per call.
const MCP_START_RATE_LIMIT_MAX = 5;

interface McpCheckRecord {
  url: string;
  status: "pending" | "paid" | "done";
  result?: CompatibilityReport;
  /** Epoch ms — set once payment is confirmed; a re-check is allowed until this time. */
  recheckAvailableUntil?: number;
}

interface McpCheckStartPayload {
  url?: string;
}

async function handleMcpCheckStart(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!isAllowedOrigin(request)) {
    return new Response("Forbidden", { status: 403 });
  }

  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (
    await isRateLimited(env, ip, MCP_START_RATE_LIMIT_MAX, "ratelimit-mcpstart")
  ) {
    return new Response("Too Many Requests", { status: 429 });
  }

  let payload: McpCheckStartPayload;
  try {
    payload = await request.json();
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }

  const targetUrl = payload.url;
  if (!targetUrl || typeof targetUrl !== "string") {
    return new Response("Expected JSON body: { url: string }", {
      status: 400,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return new Response("Invalid URL", { status: 400 });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return new Response("Only http:// and https:// URLs are supported", {
      status: 400,
    });
  }

  const token = crypto.randomUUID();
  const redirectUrl = `${siteConfig.url}/tools/mcp-compatibility-checker/result/?token=${token}`;

  // MCP_CHECK_FREE_MODE (src/config.ts): skips createCheckout() entirely and
  // writes the record straight to "paid" — the exact same shape
  // handleLemonSqueezyWebhook writes on a real confirmed order (status +
  // recheckAvailableUntil together) — so handleMcpCheckStatus's existing
  // "paid" branch runs the probe exactly the way it does for a real
  // payment. That function has no idea (and doesn't need to know) whether a
  // record reached "paid" via a webhook or via this bypass; it's the same
  // bytes in KV either way. Reusing the `checkoutUrl` response key means
  // McpCompatibilityCheckerWidget.astro's `window.location.href =
  // data.checkoutUrl` needs zero changes — it navigates straight to the
  // result page instead of to Lemon Squeezy, and everything downstream is
  // the untouched, already-working paid-flow code path.
  if (MCP_CHECK_FREE_MODE) {
    const record: McpCheckRecord = {
      url: targetUrl,
      status: "paid",
      recheckAvailableUntil: Date.now() + RECHECK_WINDOW_MS,
    };
    await env.SESSION_KV.put(
      `${MCP_CHECK_KEY_PREFIX}${token}`,
      JSON.stringify(record),
      { expirationTtl: MCP_CHECK_TTL_SECONDS },
    );
    return new Response(JSON.stringify({ checkoutUrl: redirectUrl }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  const record: McpCheckRecord = { url: targetUrl, status: "pending" };
  await env.SESSION_KV.put(
    `${MCP_CHECK_KEY_PREFIX}${token}`,
    JSON.stringify(record),
    { expirationTtl: MCP_CHECK_TTL_SECONDS },
  );

  const checkoutResult = await createCheckout(
    {
      apiKey: env.LEMON_SQUEEZY_API_KEY,
      storeId: env.LEMON_SQUEEZY_STORE_ID,
      variantId: env.LEMON_SQUEEZY_VARIANT_ID,
    },
    { token, redirectUrl },
  );

  if ("error" in checkoutResult) {
    return new Response(checkoutResult.error, { status: 502 });
  }

  return new Response(
    JSON.stringify({ checkoutUrl: checkoutResult.checkoutUrl }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

/**
 * Lemon Squeezy webhook receiver. Deliberately does NOT go through
 * isAllowedOrigin()/isRateLimited() — the caller is Lemon Squeezy's own
 * servers, not a browser on this site, so an Origin check would either
 * reject legitimate calls or (since no Origin header is sent) pass
 * everything through anyway. The HMAC signature check below is the real
 * authentication mechanism here, and it alone is sufficient: an attacker
 * without the webhook secret cannot produce a valid signature no matter
 * how many requests they send.
 */
async function handleLemonSqueezyWebhook(
  request: Request,
  env: Env,
): Promise<Response> {
  const rawBody = await request.text();
  const signature = request.headers.get("X-Signature");
  const valid = await verifyWebhookSignature(
    rawBody,
    signature,
    env.LEMON_SQUEEZY_WEBHOOK_SECRET,
  );
  if (!valid) {
    return new Response("Invalid signature", { status: 401 });
  }

  // Only order_created moves a record from "pending" to "paid" — this
  // product is a one-time purchase, not a subscription, so no other Lemon
  // Squeezy event type is relevant here.
  if (request.headers.get("X-Event-Name") !== "order_created") {
    return new Response(null, { status: 204 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }

  const token = (payload as { meta?: { custom_data?: { token?: unknown } } })
    ?.meta?.custom_data?.token;
  if (typeof token !== "string") {
    return new Response("Missing custom_data.token", { status: 400 });
  }

  const key = `${MCP_CHECK_KEY_PREFIX}${token}`;
  const existingRaw = await env.SESSION_KV.get(key);
  if (!existingRaw) {
    // Token already expired or never existed — not the webhook's fault;
    // acknowledge rather than error so Lemon Squeezy doesn't retry
    // indefinitely for a record that's simply gone.
    return new Response(null, { status: 204 });
  }

  const existing = JSON.parse(existingRaw) as McpCheckRecord;
  if (existing.status === "pending") {
    // The re-check window starts from confirmed payment, not from whenever
    // the reader happens to first view the result — those are usually
    // seconds apart, but payment is the actual event being purchased.
    const updated: McpCheckRecord = {
      ...existing,
      status: "paid",
      recheckAvailableUntil: Date.now() + RECHECK_WINDOW_MS,
    };
    await env.SESSION_KV.put(key, JSON.stringify(updated), {
      expirationTtl: MCP_CHECK_TTL_SECONDS,
    });
  }

  return new Response(null, { status: 204 });
}

async function handleMcpCheckStatus(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!isAllowedOrigin(request)) {
    return new Response("Forbidden", { status: 403 });
  }

  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (
    await isRateLimited(env, ip, RATE_LIMIT_MAX_REQUESTS, "ratelimit-mcpstatus")
  ) {
    return new Response("Too Many Requests", { status: 429 });
  }

  const token = new URL(request.url).searchParams.get("token");
  if (!token) {
    return new Response("Missing token", { status: 400 });
  }

  const key = `${MCP_CHECK_KEY_PREFIX}${token}`;
  const raw = await env.SESSION_KV.get(key);
  if (!raw) {
    return new Response(JSON.stringify({ status: "not_found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }

  const record = JSON.parse(raw) as McpCheckRecord;

  if (record.status === "pending") {
    return new Response(JSON.stringify({ status: "pending" }), {
      status: 202,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (record.status === "done" && record.result) {
    return new Response(
      JSON.stringify({
        status: "done",
        url: record.url,
        result: record.result,
        recheckAvailableUntil: record.recheckAvailableUntil ?? null,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }

  // record.status === "paid" — claim it (flip to "done") by writing the
  // computed result back immediately after probing, so a same-token
  // double-request only ever risks a duplicate outbound probe, never a
  // duplicate charge or a free extra check (see the module comment above).
  const probe = await probeMcpServer(record.url);
  const result = classifyCompatibility(probe);
  const updated: McpCheckRecord = { ...record, status: "done", result };
  await env.SESSION_KV.put(key, JSON.stringify(updated), {
    expirationTtl: MCP_CHECK_TTL_SECONDS,
  });

  return new Response(
    JSON.stringify({
      status: "done",
      url: updated.url,
      result,
      recheckAvailableUntil: updated.recheckAvailableUntil ?? null,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

interface McpCheckRecheckPayload {
  token?: string;
}

/**
 * Re-runs the live probe for an already-paid token, within the bounded
 * re-check window set at payment confirmation (RECHECK_WINDOW_HOURS) — the
 * fix for the original design's "pay again just to confirm your fix
 * worked" friction. Gated on an existing "done" record with a valid token
 * (unguessable, crypto.randomUUID()), so — unlike /api/mcp-check/start —
 * this can't be used to get a free first check; it can only re-run a probe
 * someone already paid for.
 */
async function handleMcpCheckRecheck(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!isAllowedOrigin(request)) {
    return new Response("Forbidden", { status: 403 });
  }

  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (await isRateLimited(env, ip, 10, "ratelimit-mcprecheck")) {
    return new Response("Too Many Requests", { status: 429 });
  }

  let payload: McpCheckRecheckPayload;
  try {
    payload = await request.json();
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }

  const token = payload.token;
  if (!token) {
    return new Response("Expected JSON body: { token: string }", {
      status: 400,
    });
  }

  const key = `${MCP_CHECK_KEY_PREFIX}${token}`;
  const raw = await env.SESSION_KV.get(key);
  if (!raw) {
    return new Response(JSON.stringify({ status: "not_found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }

  const record = JSON.parse(raw) as McpCheckRecord;
  if (record.status !== "done") {
    return new Response(JSON.stringify({ status: "not_ready" }), {
      status: 409,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (
    !record.recheckAvailableUntil ||
    Date.now() > record.recheckAvailableUntil
  ) {
    return new Response(JSON.stringify({ status: "recheck_expired" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }

  const probe = await probeMcpServer(record.url);
  const result = classifyCompatibility(probe);
  const updated: McpCheckRecord = { ...record, result };
  await env.SESSION_KV.put(key, JSON.stringify(updated), {
    expirationTtl: MCP_CHECK_TTL_SECONDS,
  });

  return new Response(
    JSON.stringify({
      status: "done",
      url: updated.url,
      result,
      recheckAvailableUntil: updated.recheckAvailableUntil ?? null,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

const CMS_OAUTH_SCOPE = "repo";

function cmsSetupPage(message: string): Response {
  const html = `<!doctype html><meta charset="utf-8"><title>CMS setup</title>
<body style="font:16px/1.5 system-ui;max-width:40rem;margin:4rem auto;padding:0 1rem">
<h1>CMS login is not configured yet</h1>
<p>${message}</p>
</body>`;
  return new Response(html, {
    status: 503,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

function handleCmsAuth(request: Request, env: Env): Response {
  if (!env.GITHUB_OAUTH_CLIENT_ID || !env.GITHUB_OAUTH_CLIENT_SECRET) {
    return cmsSetupPage(
      "Create a GitHub OAuth app with callback https://bytetech247.com/api/auth/callback, then set GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET as Worker secrets.",
    );
  }
  const url = new URL(request.url);
  const target = new URL("https://github.com/login/oauth/authorize");
  target.searchParams.set("client_id", env.GITHUB_OAUTH_CLIENT_ID);
  target.searchParams.set("scope", CMS_OAUTH_SCOPE);
  target.searchParams.set("redirect_uri", `${url.origin}/api/auth/callback`);
  return Response.redirect(target.toString(), 302);
}

async function handleCmsAuthCallback(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!env.GITHUB_OAUTH_CLIENT_ID || !env.GITHUB_OAUTH_CLIENT_SECRET) {
    return cmsSetupPage("GitHub OAuth secrets are not set.");
  }
  const code = new URL(request.url).searchParams.get("code");
  if (!code) return new Response("Missing code", { status: 400 });

  const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_OAUTH_CLIENT_ID,
      client_secret: env.GITHUB_OAUTH_CLIENT_SECRET,
      code,
    }),
  });
  const token = (await tokenRes.json()) as {
    access_token?: string;
    error?: string;
  };
  if (!token.access_token) {
    return new Response(token.error ?? "GitHub token exchange failed", {
      status: 401,
    });
  }

  const payload = JSON.stringify({
    token: token.access_token,
    provider: "github",
  });
  const html = `<!doctype html><meta charset="utf-8"><title>Authorizing</title>
<script>
(function () {
  var msg = "authorization:github:success:" + ${JSON.stringify(payload)};
  function receive(e) {
    window.opener.postMessage(msg, e.origin);
    window.removeEventListener("message", receive, false);
  }
  window.addEventListener("message", receive, false);
  window.opener.postMessage("authorizing:github", "*");
})();
</script>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
