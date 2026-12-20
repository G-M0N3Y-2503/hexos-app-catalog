import { expect, test } from "bun:test";
import { defineSsoSpoke } from "../authentik/client";
import type { SpokeContext } from "../authentik/types";
import type { ContextMount } from "./hook_context";

/**
 * Lifecycle tests for the shared SSO spoke runner, driven through
 * `defineSsoSpoke` with a stubbed hook context — the same entry point every
 * spoke hook calls. These pin the authentik API contract this repo depends on:
 * the provider POST body, the application link, and that `setup_urls` is
 * consumed verbatim instead of re-derived from authentik's origin.
 *
 * Sibling file `sso_spoke_configs.test.ts` covers the app-specific config
 * builders; this file covers the hub side they all share.
 */

const AUTHENTIK_ORIGIN = "https://sso.example.com";

const MOUNT: ContextMount = {
  hostPath: "/mnt/tank/jellyfin",
  containerPath: "/config",
  localPath: "/mnt/tank/jellyfin",
};

const PROVIDER = { pk: 42, name: "jellyfin", client_id: "cid", client_secret: "csec" };
/**
 * A reused provider already carrying this spoke's strict redirect URI: the
 * healthy re-run state where reads must never turn into writes.
 */
const REUSED_PROVIDER = {
  ...PROVIDER,
  redirect_uris: [{ matching_mode: "strict", url: "http://jellyfin.local:8096/oauth/oidc" }],
};
/** A reused provider whose redirect URI drifted (stale or non-strict). */
const DRIFTED_PROVIDER = {
  ...PROVIDER,
  redirect_uris: [{ matching_mode: "strict", url: "https://old-host.example.com/oauth/oidc" }],
};
const APPLICATION = { name: "HexOS SSO — Jellyfin", slug: "jellyfin-app", provider: 42 };

/**
 * Setup URLs authentik reports for a linked provider. The origin here
 * deliberately differs from `AUTHENTIK_ORIGIN`, so any issuer or endpoint
 * re-derived from the resolved API base — rather than read back — fails the
 * verbatim test below. Both spellings are what authentik's router returns;
 * behind a reverse proxy they need not match.
 */
const SETUP_URLS = {
  issuer: "https://proxy.example.internal/application/o/jellyfin-app/",
  authorize: "https://proxy.example.internal/application/o/authorize/",
  token: "https://proxy.example.internal/application/o/token/",
  user_info: "https://proxy.example.internal/application/o/userinfo/",
  provider_info: "https://proxy.example.internal/application/o/jellyfin-app/.well-known/openid-configuration",
  logout: "https://proxy.example.internal/application/o/jellyfin-app/end-session/",
};

interface Call {
  partnerId: string;
  method: string;
  path: string;
  body: unknown;
}

/**
 * A stubbed hook context. Routes are matched in declaration order against
 * `"METHOD /api/v3/..."` and the first hit wins; an unmatched call throws, so
 * adding a authentik request to the client without a matching route fails here
 * rather than resolving to `undefined`.
 */
function makeCtx(
  routes: Array<{ when: RegExp; json?: unknown; status?: number }>,
  opts: { authentikUrl?: string | null; appUrl?: string; mounts?: ContextMount[] } = {},
) {
  const authentikUrl = opts.authentikUrl === undefined ? AUTHENTIK_ORIGIN : opts.authentikUrl;
  const calls: Call[] = [];
  const logs: string[] = [];
  const registered: string[] = [];
  const emitted: string[] = [];

  const ctx = {
    partnerRequest: async (partnerId: string, url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const path = url.startsWith(AUTHENTIK_ORIGIN) ? url.slice(AUTHENTIK_ORIGIN.length) : url;
      calls.push({
        partnerId,
        method,
        path,
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      });
      const route = routes.find((r) => r.when.test(`${method} ${path}`));
      if (!route) throw new Error(`unstubbed authentik call: ${method} ${path}`);
      return new Response(route.json === undefined ? "" : JSON.stringify(route.json), {
        status: route.status ?? 200,
        headers: { "Content-Type": "application/json" },
      });
    },
    registerCheckpoints: async (cpts: { id: string; message: string }[]) => {
      for (const cpt of cpts) registered.push(cpt.id);
    },
    log: (msg: string) => {
      logs.push(msg);
    },
    emitCheckpoint: async (id: string) => {
      emitted.push(id);
    },
    getInstalledAppUrl: async (appId: string) =>
      appId === "authentik" ? authentikUrl : (opts.appUrl ?? null),
    getInstalledAppMounts: async (_appId: string) => opts.mounts ?? [MOUNT],
    fail: (msg: string, _details?: Array<{ label: string; value: string }>): never => {
      throw new Error(`ctx.fail: ${msg}`);
    },
  };

  return { ctx, calls, logs, registered, emitted };
}

/** The flow lookups a provider creation needs, plus a provider that must be created. */
const FLOW_ROUTES = [
  { when: /^GET \/api\/v3\/flows\/instances\/default-provider-authorization-explicit-consent\/$/, json: { pk: "auth-flow-pk" } },
  { when: /^GET \/api\/v3\/flows\/instances\/default-provider-invalidation-flow\/$/, json: { pk: "invalidation-flow-pk" } },
];
const CREATE_PROVIDER = { when: /^POST \/api\/v3\/providers\/oauth2\/$/, json: PROVIDER };
const SETUP_URL_ROUTE = {
  when: /^GET \/api\/v3\/providers\/oauth2\/42\/setup_urls\/$/,
  json: SETUP_URLS,
};

/**
 * The routes for a first run against a clean authentik: no provider, no
 * application. `over` replaces a single response for the variants below.
 */
function freshRoutes(over: Record<string, { when: RegExp; json?: unknown; status?: number }> = {}) {
  const byPath: Record<string, { when: RegExp; json?: unknown; status?: number }> = {
    noProvider: { when: /^GET \/api\/v3\/providers\/oauth2\/\?name=jellyfin$/, json: { results: [] } },
    noApplication: { when: /^GET \/api\/v3\/core\/application\/jellyfin-app\/$/, status: 404 },
    createApplication: { when: /^POST \/api\/v3\/core\/application\/$/, json: APPLICATION },
    setupUrls: SETUP_URL_ROUTE,
    ...over,
  };
  return [...FLOW_ROUTES, byPath.noProvider, CREATE_PROVIDER, byPath.noApplication, byPath.createApplication, byPath.setupUrls];
}

interface RunArgs {
  redirectUri?: string;
  isConfigured?: (spoke: SpokeContext) => Promise<boolean>;
  configure?: (spoke: SpokeContext) => Promise<void>;
}

async function runSsoSpoke(
  stub: ReturnType<typeof makeCtx>,
  args: RunArgs = {},
) {
  return defineSsoSpoke(stub.ctx, {
    appId: "jellyfin",
    appTitle: "Jellyfin",
    redirectUriPath: "/oauth/oidc",
    configure: args.configure ?? (async () => {}),
    ...(args.redirectUri === undefined ? {} : { redirectUri: args.redirectUri }),
    ...(args.isConfigured === undefined ? {} : { isConfigured: args.isConfigured }),
  });
}

test("provider creation registers a strict redirect URI and both flow PKs", async () => {
  const stub = makeCtx(freshRoutes(), { appUrl: "http://jellyfin.local:8096" });
  const spoke = await runSsoSpoke(stub);

  expect(spoke.provider).toEqual(PROVIDER);
  expect(spoke.redirectUri).toBe("http://jellyfin.local:8096/oauth/oidc");

  // Every call goes through the platform's partner bridge for authentik.
  expect(stub.calls.every((c) => c.partnerId === "authentik")).toBe(true);

  const createAt = stub.calls.findIndex(
    (c) => c.method === "POST" && c.path === "/api/v3/providers/oauth2/",
  );
  expect(createAt).toBeGreaterThan(-1);

  const body = stub.calls[createAt].body as Record<string, unknown>;
  expect(body).toEqual({
    name: "jellyfin",
    client_type: "confidential",
    redirect_uris: [{ matching_mode: "strict", url: "http://jellyfin.local:8096/oauth/oidc" }],
    authorization_flow: "auth-flow-pk",
    invalidation_flow: "invalidation-flow-pk",
  });

  // The provider is looked up first, and the flow PKs are only resolved when
  // it is missing — they go in the POST's body.
  expect(stub.calls.slice(0, createAt).map((c) => `${c.method} ${c.path}`)).toEqual([
    "GET /api/v3/providers/oauth2/?name=jellyfin",
    "GET /api/v3/flows/instances/default-provider-authorization-explicit-consent/",
    "GET /api/v3/flows/instances/default-provider-invalidation-flow/",
  ]);
});

test("the application is created linked to the provider", async () => {
  const stub = makeCtx(freshRoutes(), { appUrl: "http://jellyfin.local:8096" });
  await runSsoSpoke(stub);

  const create = stub.calls.find(
    (c) => c.method === "POST" && c.path === "/api/v3/core/application/",
  );
  expect(create?.body).toEqual({
    name: "HexOS SSO — Jellyfin",
    slug: "jellyfin-app",
    provider: 42,
  });
});

test("setup_urls are consumed verbatim, not rebuilt from the origin", async () => {
  const stub = makeCtx(freshRoutes(), { appUrl: "http://jellyfin.local:8096" });
  const spoke = await runSsoSpoke(stub);

  expect(spoke.baseUrl).toBe(AUTHENTIK_ORIGIN);
  expect(spoke.issuer).toBe(SETUP_URLS.issuer);
  expect(spoke.oidc).toEqual({
    authorizationEndpoint: SETUP_URLS.authorize,
    tokenEndpoint: SETUP_URLS.token,
    userinfoEndpoint: SETUP_URLS.user_info,
    endSessionEndpoint: SETUP_URLS.logout,
    discoveryUrl: SETUP_URLS.provider_info,
  });

  // Guard the guard: this fixture only proves pass-through while its origin
  // differs from the resolved API base.
  expect(new URL(spoke.issuer).origin).not.toBe(spoke.baseUrl);
});

test("a provider with no linked application fails before configuring", async () => {
  for (const key of ["issuer", "provider_info", "logout"] as const) {
    let configured = false;
    const stub = makeCtx(freshRoutes({
      setupUrls: {
        when: SETUP_URL_ROUTE.when,
        json: { ...SETUP_URLS, [key]: null },
      },
    }), { appUrl: "http://jellyfin.local:8096" });

    await expect(
      runSsoSpoke(stub, { configure: async () => { configured = true; } }),
    ).rejects.toThrow("not linked to an application");
    expect(configured).toBe(false);
  }
});

test("an existing provider and linked application are read, never rewritten", async () => {
  const stub = makeCtx([
    ...FLOW_ROUTES,
    { when: /^GET \/api\/v3\/providers\/oauth2\/\?name=jellyfin$/, json: { results: [REUSED_PROVIDER] } },
    { when: /^GET \/api\/v3\/core\/application\/jellyfin-app\/$/, json: { ...APPLICATION } },
    SETUP_URL_ROUTE,
  ], { appUrl: "http://jellyfin.local:8096" });

  const spoke = await runSsoSpoke(stub);

  // Re-running must not rotate credentials: reads only, no writes at all.
  expect(stub.calls.filter((c) => c.method !== "GET")).toEqual([]);
  expect(spoke.provider).toEqual(REUSED_PROVIDER);
});

test("a reused provider with a drifted redirect URI is repaired with a PATCH", async () => {
  const stub = makeCtx([
    ...FLOW_ROUTES,
    { when: /^GET \/api\/v3\/providers\/oauth2\/\?name=jellyfin$/, json: { results: [DRIFTED_PROVIDER] } },
    { when: /^PATCH \/api\/v3\/providers\/oauth2\/42\/$/, json: REUSED_PROVIDER },
    { when: /^GET \/api\/v3\/core\/application\/jellyfin-app\/$/, json: { ...APPLICATION } },
    SETUP_URL_ROUTE,
  ], { appUrl: "http://jellyfin.local:8096" });

  const spoke = await runSsoSpoke(stub);

  const patch = stub.calls.find(
    (c) => c.method === "PATCH" && c.path === "/api/v3/providers/oauth2/42/",
  );
  expect(patch?.body).toEqual({
    redirect_uris: [{ matching_mode: "strict", url: "http://jellyfin.local:8096/oauth/oidc" }],
  });
  // The patched provider flows into the rest of the spoke config.
  expect(spoke.provider).toEqual(REUSED_PROVIDER);
});

test("an orphaned application is re-linked with a PATCH", async () => {
  const stub = makeCtx([
    ...FLOW_ROUTES,
    { when: /^GET \/api\/v3\/providers\/oauth2\/\?name=jellyfin$/, json: { results: [REUSED_PROVIDER] } },
    // No provider link — what a partially completed earlier run leaves behind.
    { when: /^GET \/api\/v3\/core\/application\/jellyfin-app\/$/, json: { name: "HexOS SSO — Jellyfin", slug: "jellyfin-app", provider: null } },
    { when: /^PATCH \/api\/v3\/core\/application\/jellyfin-app\/$/, json: { ...APPLICATION } },
    SETUP_URL_ROUTE,
  ], { appUrl: "http://jellyfin.local:8096" });

  await runSsoSpoke(stub);

  const patch = stub.calls.find((c) => c.method === "PATCH");
  expect(patch?.body).toEqual({ provider: 42 });
});

test("configure is skipped when the spoke reports it is already configured", async () => {
  let configured = false;
  const stub = makeCtx(freshRoutes(), { appUrl: "http://jellyfin.local:8096" });

  await runSsoSpoke(stub, {
    isConfigured: async () => true,
    configure: async () => { configured = true; },
  });

  expect(configured).toBe(false);
  expect(stub.logs.filter((l) => l.includes("already configured"))).toEqual([
    "Jellyfin: already configured, skipping",
  ]);
  // The checkpoint is emitted either way, so onboarding progress stays linear.
  expect(stub.emitted).toEqual(["createSpoke", "configure-jellyfin-sso"]);
});

test("the redirect URI comes from the override when one is given", async () => {
  const stub = makeCtx(freshRoutes(), { appUrl: "http://jellyfin.local:8096" });
  const spoke = await runSsoSpoke(stub, { redirectUri: "http://{{ jellyfinHost }}/oauth/oidc" });

  expect(spoke.redirectUri).toBe("http://{{ jellyfinHost }}/oauth/oidc");
});

test("a missing authentik install fails before anything is created", async () => {
  const stub = makeCtx(freshRoutes(), { authentikUrl: null, appUrl: "http://jellyfin.local:8096" });

  await expect(runSsoSpoke(stub)).rejects.toThrow("No URL found for authentik");
  expect(stub.calls).toEqual([]);
});