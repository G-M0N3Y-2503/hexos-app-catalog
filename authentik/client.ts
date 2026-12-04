// Shared HTTP client for authentik API operations.
// Eliminates duplicate fetch/parsing/error-handling across spoke hooks.
//
// Each hook script compiles standalone, so the client is inlined into each bundle
// (the code is small — ~40 lines). Type imports are handled via types.ts.

import type { SsoManifest, AuthentikProvider, AuthentikApplication, SpokeSsoConfig, SpokeSsoResult, SpokeContext, RunSsoFlowConfig, AuthentikOidcEndpoints, VerifyStrategy } from "./types";
import { hasCustomVerify } from "./types";
import type { ContextMount } from "../_lib/hook_context";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Build auth headers for an authentik API request.
 */
export function authHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

/**
 * Generic authentik v3 API request.
 *
 * `apiBase` is the full admin API base (issuer + `/api/v3`) — the same base the
 * hub uses, so spokes and hub can't drift. A 404 resolves to `undefined` (the
 * resource simply doesn't exist yet); any other non-2xx throws with the body so
 * the failure is diagnosable.
 */
export async function authentikRequest<T>(
  apiBase: string,
  token: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T | undefined> {
  const isGet = method === "GET";
  const resp = await fetch(`${apiBase}${path}`, {
    method,
    headers: authHeaders(token),
    body: isGet || body === undefined ? undefined : JSON.stringify(body),
  });
  if (resp.status === 404) return undefined;
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`${resp.status} ${resp.statusText} on ${method} ${path}: ${text}`);
  }
  if (resp.status === 204) return undefined;
  return (await resp.json()) as T;
}

/**
 * Get a provider by slug from authentik API (v3).
 */
export async function getProvider(
  apiBase: string,
  token: string,
  slug: string,
): Promise<AuthentikProvider | undefined> {
  return authentikRequest<AuthentikProvider>(apiBase, token, "GET", `/providers/oauth2/${encodeURIComponent(slug)}/`);
}

/**
 * Get an application by slug from authentik API (v3).
 */
export async function getApplication(
  apiBase: string,
  token: string,
  slug: string,
): Promise<AuthentikApplication | undefined> {
  return authentikRequest<AuthentikApplication>(apiBase, token, "GET", `/core/application/${encodeURIComponent(slug)}/`);
}

/** Manifest filename written into authentik's data volume by the hub. */
export const MANIFEST_FILENAME = "hexos-sso-manifest.json";
/**
 * Resolve the manifest path from the platform: authentik's data mount →
 * manifest file. Returns undefined when the data mount can't be discovered.
 */
export async function ssoManifestPath(ctx: { getInstalledAppMounts?: (appId: string) => Promise<ContextMount[]> | ContextMount[] }): Promise<string | undefined> {
  if (!ctx.getInstalledAppMounts) return undefined;
  try {
    const dataMount = (await ctx.getInstalledAppMounts("authentik")).find(
      (m) => m.containerPath?.includes("data") || m.containerPath === "/data",
    );
    if (dataMount?.localPath) return join(dataMount.localPath, MANIFEST_FILENAME);
  } catch {
    /* discovery failed — caller reports a missing manifest */
  }
  return undefined;
}

/**
 * Parse and validate a manifest.json string.
 * Validates version === 1 and the presence of `token`,
 * throwing on any mismatch. The issuer is not carried in the manifest —
 * spokes derive it from authentik's installed URL at read time.
 */
export function parseManifest(raw: string): SsoManifest {
  let manifest: unknown;
  try {
    manifest = JSON.parse(raw);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`Failed to parse SSO manifest: ${msg}`);
  }
  if (typeof manifest !== "object" || manifest === null) {
    throw new Error("SSO manifest is not a valid JSON object");
  }
  const m = manifest as Record<string, unknown>;
  if (typeof m.version !== "number") {
    throw new Error("SSO manifest missing numeric 'version' field");
  }
  if (m.version !== 1) {
    throw new Error(
      `Manifest version ${m.version} is not supported. ` +
      "You may need to update HexOS or contact support.",
    );
  }
  if (typeof m.token !== "string" || m.token.trim().length === 0) {
    throw new Error("SSO manifest is missing the 'token' field");
  }
  return m as unknown as SsoManifest;
}

/**
 * Read the SSO manifest from authentik's data mount. The mount is discovered
 * via the platform — there is no hardcoded fallback path — so a missing path
 * means authentik isn't installed or the hub hook hasn't run yet.
 */
export async function readManifest(ctx: {
  getInstalledAppMounts?: (appId: string) => Promise<ContextMount[]> | ContextMount[];
}): Promise<SsoManifest> {
  const manifestPath = await ssoManifestPath(ctx);
  if (!manifestPath) {
    throw new Error(
      "Couldn't locate authentik's data mount. " +
      "Is authentik installed and has the hub hook run?",
    );
  }
  if (!existsSync(manifestPath)) {
    throw new Error(
      `No SSO manifest found at ${manifestPath}. ` +
      "Is authentik installed and has the hub hook run?",
    );
  }
  try {
    return parseManifest(readFileSync(manifestPath, "utf-8"));
  } catch (e: unknown) {
    throw new Error(
      `Failed to read SSO manifest at ${manifestPath}: ` +
      (e instanceof Error ? e.message : String(e)),
    );
  }
}

/**
 * Create (or reuse) an on-demand SSO spoke in authentik.
 *
 * Flow — always idempotent, so re-running a hook never rotates credentials:
 * 1. Reuse the provider if it already exists; otherwise create one (authentik
 *    auto-generates client_id/client_secret on creation).
 * 2. Reuse the paired application if it exists; otherwise create it.
 * 3. Return both resources.
 */
export async function createSsoApp(
  apiBase: string,
  token: string,
  config: SpokeSsoConfig,
): Promise<SpokeSsoResult> {
  const { providerSlug, providerDisplay } = config;
  // providerSlug is always the spoke's appId, so the derived `${providerSlug}-app`
  // slug is unique per spoke; there is no cross-slot sharing to worry about.
  const appSlug = `${providerSlug}-app`;

  // Reuse an existing provider if present (idempotent). The client_id/secret are
  // generated by authentik on creation, so recreating would rotate credentials
  // and break already-wired clients.
  let provider = await getProvider(apiBase, token, providerSlug);
  if (!provider) {
    provider = await authentikRequest<AuthentikProvider>(apiBase, token, "POST", "/providers/oauth2/", {
      name: providerDisplay,
      slug: providerSlug,
      client_type: "confidential",
      client_authentication_method: "secret-basic",
      pkce_required: false,
      skip_consent: true,
      authorization_flow: "default-provider-authorization-explicit-consent",
      token_flow: "default-token",
    });
    if (!provider) throw new Error("authentik did not return the created provider.");
  }

  // Reuse the paired application if present.
  let application = await getApplication(apiBase, token, appSlug);
  if (!application) {
    application = await authentikRequest<AuthentikApplication>(apiBase, token, "POST", "/core/application/", {
      name: `HexOS SSO — ${providerDisplay}`,
      slug: appSlug,
      provider: provider.slug,
    });
    if (!application) throw new Error("authentik did not return the created application.");
  }

  return { provider, application };
}

/**
 * Derive the canonical authentik OIDC endpoints + discovery URL from an issuer.
 *
 * All spokes call this so no app hook ever hardcodes authentik's internal paths.
 * The discovery URL is what most OIDC clients can consume directly.
 * The endpoint paths are version-pinned to authentik's current layout; the hub's
 * OpenAPI drift check (authentik_hook.ts) warns if they change.
 */
export function discoverOidc(issuer: string): { discoveryUrl: string; oidc: AuthentikOidcEndpoints } {
  const base = issuer.replace(/\/+$/, "");
  return {
    discoveryUrl: `${base}/.well-known/openid-configuration/`,
    oidc: {
      authorizationEndpoint: `${base}/application/o/authorize/`,
      tokenEndpoint: `${base}/application/o/token/`,
      userinfoEndpoint: `${base}/application/o/user/`,
      jwksEndpoint: `${base}/application/o/certs/`,
      endSessionEndpoint: `${base}/application/o/logout/`,
    },
  };
}

/**
 * Log an SSO configuration completion summary.
 * Each hook calls this once after runSsoFlow returns.
 */
export function logSsoSummary(
  ctx: {
    log: (msg: string) => void;
    appTitle: string;
  },
  spoke: SpokeContext,
): void {
  ctx.log("=== SSO Configuration Complete ===");
  ctx.log(`Spoke:         ${spoke.provider.name}`);
  ctx.log(`Issuer:        ${spoke.issuer}`);
  ctx.log(`Discovery:     ${spoke.discoveryUrl}`);
  ctx.log(`${ctx.appTitle}:    ${spoke.appUrl}`);
  ctx.log(`Client ID:     ${spoke.provider.client_id}`);
}

/**
 * Shared mount resolver — tries multiple predicates to find the right mount.
 *
 * Each spoke defines its own predicates; this function tries them in order.
 * If no predicates are supplied, defaults to matching containerPath "/config".
 */
export function configMount(
  mounts: ContextMount[],
  predicates: Array<(m: ContextMount) => boolean> = [
    (m) => m.containerPath === "/config",
  ],
): ContextMount | undefined {
  for (const pred of predicates) {
    const found = mounts.find(pred);
    if (found) return found;
  }
  return undefined;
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
    ctx.fail(`No mounts found for ${appId}. Is ${appTitle} installed?`, [
      { label: "Mounts inspected", value: mirrors(mounts, 5) + (mounts.length > 5 ? "…" : "") },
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

// ── private helpers ─────────────────────────────────────────────────

/** Format mount paths for diagnostic output. */
function mirrors(mounts: ContextMount[], limit: number): string {
  return mounts.slice(0, limit).map((m) => m.hostPath).join(", ");
}

/**
 * Lifecycle runner for SSO spoke hooks.
 *
 * Abstracts the shared flow — register checkpoints, read manifest, create
 * the spoke, invoke app-specific configure & verify callbacks — so individual
 * hooks focus only on the things that differ.
 *
 * Checkpoint order (only emitted for active strategies):
 *   1. `readManifest`   — manifest read & version validated
 *   2. `createSpoke`    — provider + application created in authentik
 *  ~N. `configureX`     — app-specific configure callback (emitted after `isConfigured` check)
 *  ~N. `verifyX`        — app-specific verify callback (only when strategy is `custom`)
 *
 * Returns the constructed SpokeContext so callers can log summary info.
 */
export async function runSsoFlow(
  ctx: {
    registerCheckpoints: (cpts: { id: string; message: string }[]) => Promise<void>;
    log: (msg: string) => void;
    emitCheckpoint: (id: string) => Promise<void>;
    getInstalledAppMounts: (appId: string) => Promise<ContextMount[]> | ContextMount[];
    getInstalledAppUrl: (appId: string) => Promise<string | null>;
    fail: (msg: string, details?: Array<{ label: string; value: string }>) => never;
  },
  config: RunSsoFlowConfig,
  appUrl: string,
  redirectUri: string,
  options: {
    /** Check if the spoke is already configured. If true, skip configure entirely. */
    isConfigured?: (spoke: SpokeContext) => Promise<boolean>;
    /** App-specific configure callback. */
    configure: (spoke: SpokeContext) => Promise<boolean>;
    /** Verification strategy — `skip` by default, `{ custom }` for in-depth checks. */
    verify?: VerifyStrategy;
  },
): Promise<SpokeContext> {
  // Register checkpoints (always: readManifest, createSpoke; configure always; verify only if custom).
  // Build checkpoint messages — only add verify when custom strategy.
  const checkMessages: { id: string; message: string; addVerify: boolean }[] = [
    { id: "readManifest", message: "Reading SSO manifest (authentik)", addVerify: false },
    { id: "createSpoke", message: `Creating ${config.providerDisplay} SSO spoke in authentik`, addVerify: false },
    { id: config.configureCheckpoint, message: `Configuring ${config.providerDisplay}`, addVerify: false },
  ];
  if (hasCustomVerify(options.verify)) {
    checkMessages.push({ id: config.verifyCheckpoint, message: `Verifying ${config.providerDisplay} sign-in`, addVerify: true });
  }
  ctx.registerCheckpoints(checkMessages.map(({ id: cId, message: cMsg }) => ({ id: cId, message: cMsg })));

  // 1. Read & validate manifest.
  const manifest = await readManifest(ctx);
  ctx.log(`SSO manifest read: version=${manifest.version}`);
  await ctx.emitCheckpoint("readManifest");

  // 2. Resolve authentik's installed URL — the issuer — and derive the
  //    admin API base and canonical OIDC endpoints from it.
  const authentikUrl = await ctx.getInstalledAppUrl("authentik");
  if (!authentikUrl) {
    ctx.fail("No URL found for authentik. Is authentik installed?", [
      { label: "Installed apps", value: "(unable to enumerate)" },
    ]);
  }
  const issuer = authentikUrl.replace(/\/+$/, "");
  const apiBase = `${issuer}/api/v3`;
  ctx.log(`authentik issuer resolved: ${issuer}`);
  const token = manifest.token;
  const { discoveryUrl, oidc } = discoverOidc(issuer);

  // 3. Create (or reuse) the spoke in authentik.
  const { provider, application } = await createSsoApp(apiBase, token, {
    providerSlug: config.providerSlug,
    providerDisplay: config.providerDisplay,
  });
  ctx.log(
    `SSO spoke ready: provider="${config.providerDisplay}", application="${config.providerSlug}-app"`,
  );
  await ctx.emitCheckpoint("createSpoke");

  // 4. App-specific configure callback (with isConfigured gate).
  const spoke: SpokeContext = { provider, application, issuer, apiBase, discoveryUrl, oidc, appUrl, redirectUri };
  const alreadyConfigured =
    typeof options.isConfigured === "function"
      ? await options.isConfigured(spoke)
      : false;

  if (alreadyConfigured) {
    ctx.log(`${config.providerDisplay}: already configured, skipping`);
    await ctx.emitCheckpoint(config.configureCheckpoint);
  } else {
    const didWork = await options.configure(spoke);
    if (!didWork) {
      ctx.log(`${config.providerDisplay}: already configured, skipping`);
    }
    await ctx.emitCheckpoint(config.configureCheckpoint);
  }

  // 5. App-specific verify callback (only when custom strategy).
  if (hasCustomVerify(options.verify)) {
    await options.verify.custom(spoke, { log: ctx.log });
    await ctx.emitCheckpoint(config.verifyCheckpoint);
  }

  return spoke;
}

/** Options for a one-shot SSO spoke hook (see `defineSsoSpoke`). */
export interface SsoSpokeOptions {
  /**
   * The HexOS app id (e.g. "jellyfin"). Provider slug, display name,
   * and checkpoint ids are all derived from this — no manual boilerplate.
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
   * Returns `true` if configuration work was performed, `false` if already configured (no-op).
   * This callback runs only when `isConfigured` returns false (or is omitted).
   */
  configure: (spoke: SpokeContext) => Promise<boolean>;
  /**
   * Verification strategy:
   * - `{ skip: true }` — no verification (default). The verify checkpoint is not emitted.
   * - `{ custom: fn }` — run the verification function. The verify checkpoint is emitted.
   * When omitted, defaults to `{ skip: true }`.
   */
  verify?: VerifyStrategy;
  /**
   * Pass a URL already resolved by the spoke (via `requireAppInfo`) to skip
   * re-resolving it here. Omit and the helper resolves it for you.
   */
  appUrl?: string;
}

/**
 * One-call SSO spoke helper — the whole hub-and-spoke lifecycle in a single call.
 *
 * Wraps the shared steps a spoke would otherwise stitch together:
 *   1. validate the target app is installed and resolve its URL,
 *   2. derive provider slug, display name, checkpoint ids, and redirect URI from `appId`,
 *   3. run `runSsoFlow` (manifest → create/reuse spoke → configure → verify),
 *   4. log the completion summary.
 *
 * A new app's SSO hook is just `appId`, `appTitle`, `redirectUriPath`,
 * and the app-specific `configure` callback — no shared plumbing.
 *
 * Returns the resolved SpokeContext so a caller can log app-specific extras.
 */
export async function defineSsoSpoke(
  ctx: {
    registerCheckpoints: (cpts: { id: string; message: string }[]) => Promise<void>;
    log: (msg: string) => void;
    emitCheckpoint: (id: string) => Promise<void>;
    getInstalledAppUrl: (appId: string) => Promise<string | null>;
    getInstalledAppMounts: (appId: string) => Promise<ContextMount[]>;
    fail: (msg: string, details?: Array<{ label: string; value: string }>) => never;
  },
  opts: SsoSpokeOptions,
): Promise<SpokeContext> {
  // 1. Validate install & resolve the target app's URL (skip if the spoke did).
  const baseUrl =
    opts.appUrl ?? (await requireAppInfo(ctx, opts.appId, opts.appTitle)).baseUrl;

  // 2. Derive per-app identifiers from appId.
  const providerSlug = opts.appId;
  const providerDisplay = opts.appId;
  const configureCheckpoint = `configure-${opts.appId}-sso`;
  const verifyCheckpoint = `verify-${opts.appId}-sso`;

  // 3. Compute the redirect URI.
  const redirectUri =
    opts.redirectUri ?? `${baseUrl.replace(/\/+$/, "")}${opts.redirectUriPath ?? ""}`;

  // 4. Shared SSO lifecycle.
  const spoke = await runSsoFlow(
    ctx,
    { providerSlug, providerDisplay, configureCheckpoint, verifyCheckpoint },
    baseUrl,
    redirectUri,
    {
      isConfigured: opts.isConfigured,
      configure: opts.configure,
      verify: opts.verify ?? { skip: true },
    },
  );

  // 5. Completion summary.
  logSsoSummary({ log: ctx.log, appTitle: opts.appTitle }, spoke);
  return spoke;
}

