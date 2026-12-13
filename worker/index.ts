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

import { CATEGORY_SLUGS, siteConfig } from "../src/config";
import {
  classifyCompatibility,
  type CompatibilityReport,
} from "../src/lib/mcp-compatibility-data";
import { probeMcpServer } from "./lib/mcp-probe";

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
  /\.(html?|xml|txt|md|png|jpe?g|webp|avif|svg|ico|css|js|mjs|json|map|ya?ml|woff2?|ttf)$/i;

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

    if (url.pathname === "/api/counter" && request.method === "POST") {
      return handleCounter(request, env);
    }

    if (url.pathname === "/api/mcp-check/start" && request.method === "POST") {
      return handleMcpCheckStart(request, env);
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

function maybeApplyCsp(response: Response, nonce: string | null): Response {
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
 * passes a lower ceiling under its own key prefix because each call
 * triggers outbound probes against a user-supplied URL.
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

// MCP Compatibility Checker — free live probe. Two routes start/status
// (plus recheck), one SESSION_KV record per attempt keyed
// `mcpcheck:{token}`, moving "ready" (probe not yet run) -> "done"
// (probe ran, result cached). A bounded re-check window lets the reader
// confirm a fix without starting over. Two near-simultaneous status
// requests for the same ready token can both run the probe — a wasted
// duplicate fetch, not a billing issue.

const MCP_CHECK_KEY_PREFIX = "mcpcheck:";
const RECHECK_WINDOW_HOURS = 60;
const RECHECK_WINDOW_MS = RECHECK_WINDOW_HOURS * 60 * 60 * 1000;
const MCP_CHECK_TTL_SECONDS = Math.ceil(RECHECK_WINDOW_MS / 1000) + 3600;
// Tighter than the counter endpoint's default — each start leads to
// outbound probes against a user-supplied URL.
const MCP_START_RATE_LIMIT_MAX = 5;

interface McpCheckRecord {
  url: string;
  // "paid" is kept as a legacy synonym for "ready" so older KV records
  // from the removed Lemon Squeezy checkout path still poll correctly.
  status: "ready" | "paid" | "done";
  result?: CompatibilityReport;
  /** Epoch ms — re-check is allowed until this time. */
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

  const record: McpCheckRecord = {
    url: targetUrl,
    status: "ready",
    recheckAvailableUntil: Date.now() + RECHECK_WINDOW_MS,
  };
  await env.SESSION_KV.put(
    `${MCP_CHECK_KEY_PREFIX}${token}`,
    JSON.stringify(record),
    { expirationTtl: MCP_CHECK_TTL_SECONDS },
  );
  // `checkoutUrl` kept as the response key so the widget's existing
  // `window.location.href = data.checkoutUrl` navigation still works —
  // it always points at the result page for this free tool.
  return new Response(JSON.stringify({ checkoutUrl: redirectUrl }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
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

  // status "ready" (or legacy "paid") — run the probe once and cache it.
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
 * Re-runs the live probe for an existing token within the bounded
 * re-check window (RECHECK_WINDOW_HOURS). Gated on an existing "done"
 * record with a valid token (unguessable, crypto.randomUUID()).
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
