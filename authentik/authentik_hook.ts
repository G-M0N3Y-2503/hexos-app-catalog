// Sibling files are inlined into each bundle by the bundler.
import { writeFileSync } from "node:fs";

import type { ContextMount, HookContext } from "../_lib/hook_context";
import { BLUEPRINT_YAML } from "./blueprint";

const BLUEPRINT_FILENAME = "hexos-sso-blueprint.yaml";

/** A mount is matched by its fixed container path, falling back to a host path suffix. */
function findMount(mounts: ContextMount[], containerPath: string, hostSuffix: string = containerPath): ContextMount | undefined {
  return mounts.find((m) => m.containerPath === containerPath || m.hostPath.endsWith(hostSuffix));
}

/**
 * authentik's LDAP outpost listens on the web host's fixed port 389 (non-TLS).
 * Derived once so the install report can't drift from the value the hub
 * verified against.
 */
function ldapEndpoint(base: string): string {
  const host = base.replace(/^https?:\/\//, "").split(":")[0];
  return `ldap://${host}:389`;
}

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

export async function afterInstall(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "waitForApp", message: "Waiting for Authentik to start" },
    { id: "writeBlueprint", message: "Writing the SSO blueprint" },
    { id: "verifyApi", message: "Verifying the blueprint via the API" },
    { id: "reportDetails", message: "Reporting connection details" },
  ]);

  if (!ctx.baseUrl) ctx.fail("HexOS couldn't find this Authentik server's address");

  // 1. Wait for Authentik to become healthy.
  // The server container can take a while on first boot (DB init, migrations).
  try {
    await ctx.waitForApp("/-/health/", {
      maxAttempts: 60,
      initialDelayMs: 5_000,
      maxDelayMs: 15_000,
    });
  } catch (error) {
    ctx.fail("Authentik didn't become healthy in time", [
      { label: "Endpoint", value: `${ctx.baseUrl}/-/health/` },
      { label: "Error", value: String(error) },
    ]);
  }
  await ctx.emitCheckpoint("waitForApp");

  // 2. Find the templates mount and write the blueprint.
  const templates = findMount(ctx.mounts, "/templates");
  if (!templates) {
    ctx.fail("Couldn't find the templates directory", [
      { label: "Available mounts", value: ctx.mounts.map((m) => `${m.hostPath} → ${m.containerPath ?? "?"}`).join(", ") || "(none)" },
    ]);
  }

  const blueprintPath = templates.localPath + "/" + BLUEPRINT_FILENAME;
  try {
    writeFileSync(blueprintPath, BLUEPRINT_YAML, "utf-8");
  } catch (error) {
    ctx.fail("Couldn't write the SSO blueprint", [
      { label: "Path", value: blueprintPath },
      { label: "Error", value: String(error) },
    ]);
  }
  ctx.log(`Blueprint written to ${blueprintPath}`);
  await ctx.emitCheckpoint("writeBlueprint");

  // 3. Read the bootstrap token back from the app values — this install's own
  // API verification calls below authenticate with it.

  // ctx.baseUrl is the TrueNAS-assigned URL (includes port), used identically across all hooks in the catalog.
  // Kept as the server root (trailing-slash trimmed) for the LDAP endpoint
  // reported below; the SSO issuer itself is resolved by spokes from the
  // installed authentik URL at read-time.
  const base = ctx.baseUrl.replace(/\/+$/, "");
  // The bootstrap bearer token is authentik's own AUTHENTIK_BOOTSTRAP_TOKEN,
  // read from the app's generated app values. That is the single source of
  // truth: the platform issued this install's per-install credential at
  // install time ($PARTNER_TOKEN()), and authentik's first-start bootstrap
  // blueprint (upstream: blueprints/system/bootstrap.yaml) seeds a real,
  // non-expiring API token whose key is that exact value — no install
  // question can ever drift from it.
  if (typeof ctx.getAppValues !== "function") {
    ctx.fail("This HexOS build cannot read app values, so the SSO bootstrap token is unavailable. Update HexOS and re-run the SSO install.", [
      { label: "Reason", value: "app values are unavailable on this server" },
    ]);
  }
  const values = (await ctx.getAppValues!()) ?? {};
  const authentikValues = (values.authentik ?? {}) as {
    additional_envs?: Array<{ name?: string; value?: string }> | Record<string, string>;
  };
  const envs = authentikValues.additional_envs;
  const tokenEnv = Array.isArray(envs)
    ? envs.find((env) => env.name === "AUTHENTIK_BOOTSTRAP_TOKEN")?.value
    : envs?.AUTHENTIK_BOOTSTRAP_TOKEN;
  const token = String(tokenEnv ?? "").trim();
  if (!token) {
    ctx.fail("The SSO bootstrap token (authentik AUTHENTIK_BOOTSTRAP_TOKEN) is empty. Check the authentik app's environment and re-run the SSO install.", [
      { label: "Field", value: "AUTHENTIK_BOOTSTRAP_TOKEN" },
    ]);
  }

  // 4. Verify the blueprint was reconciled by polling for the LDAP outpost. Instead of
  // a blind sleep, we wait until the outpost appears in the API (up to a timeout).
  const apiBase = `${ctx.baseUrl}/api/v3`;
  const apiHeaders = authHeaders(token);

  ctx.log("Polling for LDAP outpost creation (blueprint reconciliation)");
  const reconciliationTimeout = 60_000; // max total wait
  const pollInterval = 2_000;
  const deadline = Date.now() + reconciliationTimeout;
  let outpostFound = false;
  while (Date.now() < deadline) {
    let res: Response;
    try {
      res = await fetch(
        `${apiBase}/outposts/?slug=truenas`,
        { headers: apiHeaders, signal: AbortSignal.timeout(5_000) },
      );
      if (res.ok) {
        const body = (await res.json()) as { results: unknown[] };
        if (body.results.length > 0) {
          outpostFound = true;
          ctx.log("LDAP outpost verified in authentik");
          break;
        }
      }
    } catch {
      // API not ready yet (connection refused / DNS) — keep polling
      await ctx.sleep(pollInterval);
      continue;
    }
    // A 401/403 is an authorization decision, not a "not provisioned yet"
    // state: the bootstrap token is being rejected. Fail loudly instead of
    // polling to the deadline and logging a warning. (Outside the try/catch
    // so ctx.fail's throw isn't swallowed.)
    if (res.status === 401 || res.status === 403) {
      ctx.fail(
        "Authentik rejected its own API secret (AUTHENTIK_BOOTSTRAP_TOKEN from the app's environment, 401/403). Verify the authentik app's environment and re-run the SSO install.",
        [
          { label: "HTTP status", value: String(res.status) },
          { label: "Token source", value: "authentik AUTHENTIK_BOOTSTRAP_TOKEN" },
        ],
      );
    }
    await ctx.sleep(pollInterval);
  }
  if (!outpostFound) {
    ctx.log("WARNING: LDAP outpost not found via API after polling — it may still be provisioning");
  }

  {
    // OpenAPI drift check: fail loudly if the token is rejected, warn if the
    // endpoint layout changed under us.
    let res: Response | undefined;
    try {
      res = await fetch(`${apiBase}/openapi.json`, { headers: apiHeaders, signal: AbortSignal.timeout(10_000) });
    } catch (error) {
      ctx.log(`WARNING: API verification skipped: ${error}`);
    }
    if (res) {
      if (res.status === 401 || res.status === 403) {
        ctx.fail(
          "Authentik rejected its own API secret (AUTHENTIK_BOOTSTRAP_TOKEN from the app's environment, 401/403). Verify the authentik app's environment and re-run the SSO install.",
          [
            { label: "HTTP status", value: String(res.status) },
            { label: "Token source", value: "authentik AUTHENTIK_BOOTSTRAP_TOKEN" },
          ],
        );
      }
      if (res.ok) {
        const openapi: { paths?: Record<string, unknown> } = await res.json();
        const expectedPaths = ["/providers/oauth2/", "/outposts/", "/core/application/"];
        const missing = expectedPaths.filter((p) => !(p in (openapi.paths ?? {})));
        if (missing.length > 0) {
          ctx.log(`WARNING: expected API paths missing from OpenAPI (possible version drift): ${missing.join(", ")}`);
        }
      }
    }
  }
  await ctx.emitCheckpoint("verifyApi");

  // 5. Report the connection details the user needs for TrueNAS LDAP config.
  ctx.log(`Authentik web:      ${ctx.baseUrl}`);
  ctx.log(`LDAP endpoint:      ${ldapEndpoint(base)}`);
  ctx.log(`Base DN:            dc=ldap,dc=goauthentik,dc=io`);
  ctx.log(`Service account DN: cn=ldapservice,ou=users,dc=ldap,dc=goauthentik,dc=io`);
  ctx.log(`OAuth2 clients will be created on-demand when spokes connect`);
  await ctx.emitCheckpoint("reportDetails");
}
