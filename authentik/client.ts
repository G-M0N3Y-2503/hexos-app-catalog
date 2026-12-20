// Shared HTTP client for authentik API operations.
// Eliminates duplicate request/error-handling across spoke hooks.
//
// Every authentik call in this file is brokered through
// ctx.partnerRequest("authentik", url): the platform attaches authentik's
// per-install credential, so no token appears in this file. Spokes reach their
// *own* app via callAppApi() instead: partnerRequest resolves credentials for
// other, connected apps, so a self-call is partnerRequest's not, and every hook
// in this catalog makes one with a plain fetch. authentik_hook.ts likewise uses
// a plain fetch with its `$PARTNER_TOKEN()` value read back from
// getAppValues(); that macro is only permitted inside app_values, so the
// read-back is how a hook reaches its own credential.
//
// Each hook script compiles standalone, so the client is inlined into each
// bundle (the code stays small). Type imports are handled via types.ts.

import type { AuthentikProvider, AuthentikApplication, SpokeSsoConfig, SpokeSsoResult, SpokeContext, AuthentikOidcEndpoints } from "./types";
import type { ContextMount, HookContext } from "../_lib/hook_context";

/**
 * The HookContext members the SSO helpers use, typed against the platform's
 * real interface so a hand-rolled mock can never silently drift from it.
 */
type SpokeCtx = Pick<
  HookContext,
  | "partnerRequest"
  | "log"
  | "registerCheckpoints"
  | "emitCheckpoint"
  | "getInstalledAppUrl"
  | "getInstalledAppMounts"
  | "fail"
>;

/**
 * Generic authentik v3 API request. The platform brokers the credential: the
 * caller passes its HookContext and the platform attaches the `$PARTNER_TOKEN()`
 * value it issued to this install — the script never handles the token itself.
 *
 * `apiBase` is the full admin API base (authentik's origin + `/api/v3`) — the
 * same base the hub uses, so spokes and hub can't drift. A 404 resolves to
 * `undefined` (the resource simply doesn't exist yet); any other non-2xx throws
 * with the body so the failure is diagnosable.
 */
async function authentikRequest<T>(
  ctx: Pick<HookContext, "partnerRequest">,
  apiBase: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T | undefined> {
  const url = `${apiBase}${path}`;
  const resp = await ctx.partnerRequest("authentik", url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (resp.status === 404) return undefined;
  if (!resp.ok) {
    const text = await resp.text().catch(() => "(unreadable)");
    throw new Error(`authentik API ${method} ${path}: ${resp.status} ${text}`);
  }
  if (resp.status === 204) return undefined;
  return (await resp.json()) as T;
}

/** authentik ships these provider flows in its default blueprint. */
const AUTHORIZATION_FLOW_SLUG = "default-provider-authorization-explicit-consent";
const INVALIDATION_FLOW_SLUG = "default-provider-invalidation-flow";

/**
 * Look up a provider by exact name (v3).
 *
 * The name filter is exact, but authentik does not enforce uniqueness and the
 * API may also answer with fuzzy matches, so the returned page is re-checked
 * for an exact name before it is treated as a hit. (There is deliberately no
 * by-slug read: authentik providers have no slug attribute.)
 */
async function findProviderByName(ctx: Pick<HookContext, "partnerRequest">, apiBase: string, name: string): Promise<AuthentikProvider | undefined> {
  const page = await authentikRequest<{ results: AuthentikProvider[] }>(
    ctx,
    apiBase,
    "GET",
    `/providers/oauth2/?name=${encodeURIComponent(name)}`,
  );
  return page?.results?.find((p) => p.name === name);
}

/**
 * Resolve a flow's UUID from the slug it is looked up by.
 *
 * Provider creation requires the *primary keys* of its authorization and
 * invalidation flows. The slugs shipped in authentik's default blueprint are
 * the stable handle we can depend on, so each is resolved through the flows
 * API, whose lookup field is the slug.
 */
async function requireFlowPk(ctx: Pick<HookContext, "partnerRequest">, apiBase: string, slug: string): Promise<string> {
  const flow = await authentikRequest<{ pk: string }>(ctx, apiBase, "GET", `/flows/instances/${encodeURIComponent(slug)}/`);
  if (!flow?.pk) {
    throw new Error(`authentik flow "${slug}" was not found — expected it to be present in a default authentik install.`);
  }
  return flow.pk;
}

/** Get a provider-linked application by slug from authentik API (v3). */
async function getApplication(ctx: Pick<HookContext, "partnerRequest">, apiBase: string, slug: string): Promise<AuthentikApplication | undefined> {
  return authentikRequest<AuthentikApplication>(ctx, apiBase, "GET", `/core/application/${encodeURIComponent(slug)}/`);
}

/**
 * Create (or reuse) an on-demand SSO spoke in authentik.
 *
 * A provider serves no OIDC endpoints until an application links to it, so the
 * provider/application pair is created together, in that order, and finished
 * before any endpoint is read back.
 *
 * Flow — always idempotent, so re-running a hook never rotates credentials:
 * 1. Reuse the provider if it already exists; otherwise create one. authentik
 *    generates client_id/client_secret on creation, so recreating would rotate
 *    credentials and break already-wired clients.
 * 2. Link the paired application to it, creating the application if absent and
 *    repairing the link if a previous attempt left the application orphaned.
 * 3. Return both resources.
 */
async function createSsoApp(ctx: Pick<HookContext, "partnerRequest">, apiBase: string, config: SpokeSsoConfig): Promise<SpokeSsoResult> {
  const { providerName, appSlug, redirectUri } = config;

  // Reuse an existing provider if present (idempotent). Flow PKs are only
  // needed when creating a provider, so re-runs never resolve them.
  let provider = await findProviderByName(ctx, apiBase, providerName);
  if (!provider) {
    const authorizationFlow = await requireFlowPk(ctx, apiBase, AUTHORIZATION_FLOW_SLUG);
    const invalidationFlow = await requireFlowPk(ctx, apiBase, INVALIDATION_FLOW_SLUG);
    provider = await authentikRequest<AuthentikProvider>(ctx, apiBase, "POST", "/providers/oauth2/", {
      name: providerName,
      client_type: "confidential",
      redirect_uris: [{ matching_mode: "strict", url: redirectUri }],
      authorization_flow: authorizationFlow,
      invalidation_flow: invalidationFlow,
    });
    if (!provider) throw new Error("authentik did not return the created provider.");
  } else if (
    !provider.redirect_uris?.some(
      (r) => r.url === redirectUri && r.matching_mode === "strict",
    )
  ) {
    // The stored URI differs from the one built from the app's current URL.
    // Write the current one back so the provider lists exactly this run's URI.
    provider = await authentikRequest<AuthentikProvider>(
      ctx,
      apiBase,
      "PATCH",
      `/providers/oauth2/${provider.pk}/`,
      { redirect_uris: [{ matching_mode: "strict", url: redirectUri }] },
    );
    if (!provider) throw new Error("authentik did not return the updated provider.");
  }

  const applicationName = `HexOS SSO — ${config.providerDisplay}`;
  let application = await getApplication(ctx, apiBase, appSlug);
  if (!application) {
    application = await authentikRequest<AuthentikApplication>(ctx, apiBase, "POST", "/core/application/", {
      name: applicationName,
      slug: appSlug,
      provider: provider.pk,
    });
    if (!application) throw new Error("authentik did not return the created application.");
  } else if (application.provider !== provider.pk) {
    // Re-link an application whose provider link is missing: the previous run
    // may have been cut short between creating the provider and linking the
    // application. A dangling application serves no endpoints.
    application = await authentikRequest<AuthentikApplication>(
      ctx,
      apiBase,
      "PATCH",
      `/core/application/${encodeURIComponent(appSlug)}/`,
      { provider: provider.pk },
    );
    if (!application) throw new Error("authentik did not return the re-linked application.");
  }

  return { provider, application };
}

/**
 * The part of authentik's `setup_urls` response the hub consumes. authentik
 * returns more (`jwks`, `dcr_registration`, ...); the nullable ones below stay
 * `null` until an application is linked to the provider.
 */
interface AuthentikSetupUrls {
  issuer: string | null;
  authorize: string;
  token: string;
  user_info: string;
  provider_info: string | null;
  logout: string | null;
}

/**
 * Read the OIDC endpoints authentik serves for a linked provider, so no app
 * hook has to know authentik's URL layout.
 *
 * Asking beats rebuilding them: the `issuer` here is the very value authentik
 * signs the `iss` claim with, and every slug-scoped path comes from its own
 * router rather than from a copy in this repo.
 *
 * A null `issuer`/`provider_info`/`logout` means the provider has no linked
 * application — it then serves no OIDC URLs at all, so fail loudly instead of
 * handing nulls to the apps, which would all fail to sign in.
 */
async function readSpokeEndpoints(
  ctx: Pick<HookContext, "partnerRequest">,
  apiBase: string,
  providerPk: number,
): Promise<{ issuer: string; oidc: AuthentikOidcEndpoints }> {
  const setup = await authentikRequest<AuthentikSetupUrls>(
    ctx,
    apiBase,
    "GET",
    `/providers/oauth2/${providerPk}/setup_urls/`,
  );
  if (!setup) {
    throw new Error(`authentik provider ${providerPk} has no setup URLs — was it just created?`);
  }
  if (!setup.issuer || !setup.provider_info || !setup.logout) {
    throw new Error(
      `authentik provider ${providerPk} is not linked to an application, so it serves no OIDC endpoints. ` +
      "Re-running the hook restores the link.",
    );
  }
  return {
    issuer: setup.issuer,
    oidc: {
      authorizationEndpoint: setup.authorize,
      tokenEndpoint: setup.token,
      userinfoEndpoint: setup.user_info,
      endSessionEndpoint: setup.logout,
      discoveryUrl: setup.provider_info,
    },
  };
}

/**
 * Log an SSO configuration completion summary.
 * Each hook calls this once after its lifecycle steps finish.
 */
function logSsoSummary(
  ctx: {
    log: (msg: string) => void;
    appTitle: string;
  },
  spoke: SpokeContext,
): void {
  ctx.log("=== SSO Configuration Complete ===");
  ctx.log(`Spoke:         ${spoke.provider.name}`);
  ctx.log(`Issuer:        ${spoke.issuer}`);
  ctx.log(`Discovery:     ${spoke.oidc.discoveryUrl}`);
  ctx.log(`${ctx.appTitle}:    ${spoke.appUrl}`);
  ctx.log(`Client ID:     ${spoke.provider.client_id}`);
}

/**
 * Resolve an app's config-directory mount: exact container-path match, or a
 * host-path suffix for chart-style storage, where the platform reports no
 * container path.
 */
export function configMount(
  mounts: ContextMount[],
  containerPath: string,
  hostSuffix: string = containerPath,
): ContextMount | undefined {
  return mounts.find(
    (m) => m.containerPath === containerPath || m.hostPath.endsWith(hostSuffix),
  );
}

/**
 * Validate that the target app is installed and discoverable.
 *
 * Pass the hook's ctx directly — it already carries the platform methods.
 * Returns `{ baseUrl, mounts }` or calls `ctx.fail()` with diagnostic
 * information if the app URL or mounts cannot be found.
 */
export async function requireAppInfo(
  ctx: {
    getInstalledAppUrl: (appId: string) => Promise<string | null>;
    getInstalledAppMounts: (appId: string) => Promise<ContextMount[]>;
    fail: (msg: string, details?: Array<{ label: string; value: string }>) => never;
  },
  appId: string,
  appTitle: string,
): Promise<{ baseUrl: string; mounts: ContextMount[] }> {
  const baseUrl = await ctx.getInstalledAppUrl(appId);
  if (!baseUrl) {
    ctx.fail(`No URL found for ${appTitle}. Is ${appTitle} installed?`, [
      { label: "Installed apps", value: "(unable to enumerate)" },
    ]);
  }

  const mounts = await ctx.getInstalledAppMounts(appId);
  if (mounts.length === 0) {
    // Nothing to enumerate here — the mount list is empty by definition, so
    // say that rather than printing a blank line of paths.
    ctx.fail(`No mounts found for ${appId}. Is ${appTitle} installed?`, [
      { label: "Mounts inspected", value: "(none — is the app installed?)" },
    ]);
  }

  return { baseUrl, mounts };
}

/**
 * Call a target app's HTTP API with error handling.
 *
 * Eliminates the per-spoke fetch wrappers (callJellyfin, callImmichApi, …).
 * Headers are additive on top of a default JSON content type; pass auth
 * headers per-app.
 *
 * This is intentionally not HookContext partnerRequest/partnerRequestJson:
 * those resolve credentials registered for *other, connected* partner apps,
 * while spokes talk to their *own* app's API authenticated with that app's
 * native credentials (its admin/API key), obtained from the app's own
 * config files or onboarding inputs. Spokes never need partner access, so
 * callAppApi stays a plain helper.
 */
export async function callAppApi<T = Record<string, unknown>>(opts: {
  baseUrl: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  /** Used in error messages so failure logs name the app (e.g. "Jellyfin"). */
  errorLabel?: string;
}): Promise<T> {
  const url =
    opts.baseUrl.replace(/\/+$/, "") +
    (opts.path.startsWith("/") ? opts.path : `/${opts.path}`);
  const label = opts.errorLabel ?? "App";
  const res = await fetch(url, {
    method: opts.method,
    headers: { "Content-Type": "application/json", ...opts.headers },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    ...(!opts.body ? {} : { body: JSON.stringify(opts.body) }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${label} ${res.status}: ${text.slice(0, 500)}`);
  }
  const text = await res.text();
  return text ? (JSON.parse(text) as T) : (undefined as T);
}

/** Options for a one-shot SSO spoke hook (see `defineSsoSpoke`). */
export interface SsoSpokeOptions {
  /**
   * The HexOS app id (e.g. "jellyfin"). Drives the provider name, the
   * application slug, and the checkpoint ids — no manual boilerplate.
   */
  appId: string;
  /** Human-facing name used in logs, checkpoint messages, and the summary (e.g. "Jellyfin"). */
  appTitle: string;
  /**
   * Redirect URI path appended to the app's base URL (e.g. "/api/openid/callback").
   * Use `redirectUri` instead for apps that use template-based URIs.
   */
  redirectUriPath?: string;
  /**
   * Full redirect URI override for apps that use template-based URIs
   * (e.g. Jellyfin's "http://{{ jellyfinHost }}/oauth/oidc").
   * When omitted, computed as `appUrl + redirectUriPath`.
   */
  redirectUri?: string;
  /**
   * Check if the spoke is already configured. If true, the configure callback
   * is skipped entirely. This is the canonical idempotency gate — the shared
   * runner will still emit the configure checkpoint but will not call configure.
   */
  isConfigured?: (spoke: SpokeContext) => Promise<boolean>;
  /**
   * The app-specific configure step. Receives the fully-resolved SpokeContext.
   * Runs only when `isConfigured` returns false (or is omitted), so it may assume
   * the spoke is not configured yet — log whatever it did and return nothing.
   */
  configure: (spoke: SpokeContext) => Promise<void>;
  /**
   * Optional in-depth check that the spoke actually signs users in. Receives
   * the fully-resolved SpokeContext; must throw on failure. When provided, a
   * `verify-<appId>-sso` checkpoint is registered and emitted after configure.
   */
  verify?: (spoke: SpokeContext) => Promise<void>;
}

/**
 * One-call SSO spoke helper — the whole hub-and-spoke lifecycle in a single call.
 *
 * Wraps the shared steps a spoke would otherwise stitch together:
 *   1. validate the target app is installed and resolve its URL,
 *   2. derive provider slug, display name, checkpoint ids, and redirect URI from `appId`,
 *   3. create/reuse the spoke in authentik, then run the app-specific configure
 *      (and optional verify) callbacks,
 *   4. log the completion summary.
 *
 * A new app's SSO hook is just `appId`, `appTitle`, `redirectUriPath`,
 * and the app-specific `configure` callback — no shared plumbing.
 *
 * Returns the resolved SpokeContext so a caller can log app-specific extras.
 */
export async function defineSsoSpoke(
  ctx: SpokeCtx,
  opts: SsoSpokeOptions,
): Promise<SpokeContext> {
  // 1. Validate install & resolve the target app's URL.
  // (requireAppInfo also fails fast when the target app has no mount; each
  // spoke that needs mounts calls it too, resolving the same platform data.)
  const { baseUrl } = await requireAppInfo(ctx, opts.appId, opts.appTitle);

  // 2. Derive per-app identifiers from appId. The app id is the stable machine
  //    key (provider name, application slug, checkpoint ids); the title is what
  //    a human reads in the authentik UI and in logs.
  const providerName = opts.appId;
  const appSlug = `${opts.appId}-app`;
  const providerDisplay = opts.appTitle;
  const configureCheckpoint = `configure-${opts.appId}-sso`;
  const verifyCheckpoint = `verify-${opts.appId}-sso`;

  // 3. Compute the redirect URI.
  const redirectUri =
    opts.redirectUri ?? `${baseUrl.replace(/\/+$/, "")}${opts.redirectUriPath ?? ""}`;

  // 4. Register checkpoints (createSpoke always; configure always; verify only when provided).
  const checkpoints: Array<{ id: string; message: string }> = [
    { id: "createSpoke", message: `Creating ${providerDisplay} SSO spoke in authentik` },
    { id: configureCheckpoint, message: `Configuring ${providerDisplay}` },
  ];
  if (opts.verify) {
    checkpoints.push({ id: verifyCheckpoint, message: `Verifying ${providerDisplay} sign-in` });
  }
  await ctx.registerCheckpoints(checkpoints);

  // 5. Resolve authentik's installed URL — its origin — and derive the admin
  //    API base. The issuer comes later, from authentik itself.
  const authentikUrl = await ctx.getInstalledAppUrl("authentik");
  if (!authentikUrl) {
    ctx.fail("No URL found for authentik. Is authentik installed?", [
      { label: "Installed apps", value: "(unable to enumerate)" },
    ]);
  }
  const hubBase = authentikUrl.replace(/\/+$/, "");
  const apiBase = `${hubBase}/api/v3`;
  ctx.log(`authentik origin resolved: ${hubBase}`);

  // 6. Create (or reuse) the spoke in authentik.
  const { provider, application } = await createSsoApp(ctx, apiBase, {
    providerName,
    providerDisplay,
    appSlug,
    redirectUri,
  });
  ctx.log(`SSO spoke ready: provider="${provider.name}", application="${application.slug}"`);
  await ctx.emitCheckpoint("createSpoke");

  // 7. Ask authentik which endpoints this provider now serves — only correct
  //    once the application link exists, which is why this follows step 6.
  const { issuer, oidc } = await readSpokeEndpoints(ctx, apiBase, provider.pk);

  // 8. App-specific configure callback (with isConfigured gate).
  const spoke: SpokeContext = { provider, baseUrl: hubBase, issuer, oidc, appUrl: baseUrl, redirectUri };
  if (opts.isConfigured && (await opts.isConfigured(spoke))) {
    ctx.log(`${providerDisplay}: already configured, skipping`);
  } else {
    await opts.configure(spoke);
  }
  await ctx.emitCheckpoint(configureCheckpoint);

  // 9. Optional in-depth verify callback.
  if (opts.verify) {
    await opts.verify(spoke);
    await ctx.emitCheckpoint(verifyCheckpoint);
  }

  // 10. Completion summary.
  logSsoSummary({ log: ctx.log, appTitle: opts.appTitle }, spoke);
  return spoke;
}

