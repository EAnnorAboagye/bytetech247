import { describe, it, expect } from "vitest";
import { handleHealth } from "../../worker/index";
import type { Env } from "../../worker/index";

describe("handleHealth", () => {
  it("returns ok with secret presence as booleans only", async () => {
    const env = {
      ASSETS: {},
      CSP_NONCE_SECRET: "nonce-value-should-never-appear",
      LEMON_SQUEEZY_API_KEY: "",
      LEMON_SQUEEZY_WEBHOOK_SECRET: undefined,
      GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
      GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret-value",
    } as unknown as Env;

    const response = handleHealth(env);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");

    const body = (await response.json()) as {
      ok: boolean;
      service: string;
      assets: boolean;
      secrets: Record<string, boolean>;
    };

    expect(body.ok).toBe(true);
    expect(body.service).toBe("bytetech247");
    expect(body.assets).toBe(true);
    expect(body.secrets).toEqual({
      cspNonce: true,
      lemonApi: false,
      lemonWebhook: false,
      githubOauth: true,
    });
    // Never leak secret material in the JSON body.
    const raw = JSON.stringify(body);
    expect(raw).not.toContain("nonce-value-should-never-appear");
    expect(raw).not.toContain("oauth-client-secret-value");
  });

  it("still returns ok when CSP secret is missing", async () => {
    const env = { ASSETS: {} } as unknown as Env;
    const body = (await handleHealth(env).json()) as {
      ok: boolean;
      secrets: { cspNonce: boolean };
    };
    expect(body.ok).toBe(true);
    expect(body.secrets.cspNonce).toBe(false);
  });
});
