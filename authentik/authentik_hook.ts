// Sibling files are inlined into each bundle by the bundler.
import { randomBytes } from "node:crypto";

import type { HookContext } from "../_lib/hook_context";
import {
  BLUEPRINT_NAME,
  LDAP_BASE_DN,
  LDAP_BIND_DN,
  OUTPOST_NAME,
  buildBlueprint,
} from "./blueprint";

/**
 * Result of reading the bind password back out of the blueprint authentik
 * already holds:
 * - `found`: a previous run stored a password (possibly null when it holds a
 *   blueprint without a key: value), with the password when present.
 * - `failed`: the lookup itself could not complete (network or API error).
 *   A re-run must never rotate the password on this path — losing access to
 *   a bound directory is worse than failing the install run.
 *
 * The blueprint is stored inline in authentik's database (see uploadBlueprint)
 * rather than as a file, so the previous run's YAML is fetched from the API.
 */
export type BindPasswordLookup =
  | { status: "found"; password: string | null }
  | { status: "failed"; detail: string };

export async function existingBindPassword(apiBase: string, headers: Record<string, string>): Promise<BindPasswordLookup> {
  let res: Response;
  try {
    res = await fetch(
      `${apiBase}/managed/blueprints/?name=${encodeURIComponent(BLUEPRINT_NAME)}`,
      { headers, signal: AbortSignal.timeout(5_000) },
    );
  } catch (error) {
    return { status: "failed", detail: `blueprint lookup failed: ${String(error)}` };
  }
  if (!res.ok) {
    return { status: "failed", detail: `blueprint lookup returned HTTP ${res.status}` };
  }
  let body: { results?: Array<{ content?: string }> } | null;
  try {
    body = (await res.json()) as { results?: Array<{ content?: string }> };
  } catch (error) {
    return { status: "failed", detail: `blueprint response was not JSON: ${String(error)}` };
  }
  const results = body?.results;
  if (!Array.isArray(results) || results.length === 0) {
    return { status: "found", password: null }; // nothing stored yet
  }
  const content = results[0]?.content;
  if (typeof content !== "string" || !content) {
    // Nothing readable to reuse; a blueprint without content carries no key.
    return { status: "found", password: null };
  }
  // Values are emitted as YAML double-quoted scalars (JSON.stringify), so a
  // quoted string may contain anything except a bare control char; fall back
  // to a plain scalar for blueprints written before quoting was introduced.
  const quoted = content.match(/^\s*key:\s*"((?:[^"\\]|\\.)*)"\s*$/m);
  if (quoted) {
    try {
      return { status: "found", password: JSON.parse(`"${quoted[1]}"`) as string };
    } catch {
      return { status: "failed", detail: "stored password is not a parseable YAML string" };
    }
  }
  const plain = content.match(/^\s*key:\s*["']?(\S+?)["']?\s*$/m);
  if (plain) return { status: "found", password: plain[1] };
  return { status: "found", password: null }; // blueprint exists but carries no key: value
}

/**
 * Upload the blueprint inline so authentik stores it in its own database
 * (BlueprintInstance with path: "" and the YAML in content) and the managed
 * blueprint importer applies it. This deliberately avoids pointing
 * AUTHENTIK_BLUEPRINTS_DIR at a host folder: authentik discovers blueprints
 * only from that one directory, so overriding it would hide the image's own
 * bundled blueprints (system bootstrap, default authentication flows) and
 * break OAuth sign-in. An inline blueprint coexists with them.
 */
async function uploadBlueprint(
  apiBase: string,
  headers: Record<string, string>,
  yaml: string,
): Promise<void> {
  const listUrl = `${apiBase}/managed/blueprints/?name=${encodeURIComponent(BLUEPRINT_NAME)}`;
  const res = await fetch(`${apiBase}/managed/blueprints/`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: BLUEPRINT_NAME,
      path: "",
      context: {},
      enabled: true,
      content: yaml,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.ok) return;
  if (res.status === 400 || res.status === 409) {
    // Already exists (409) or name clash (400): fall back to updating it.
    // Track how far the fallback got so the error thrown below names the
    // stage that actually failed instead of always blaming the POST.
    let list: { results?: Array<{ pk?: number }> } | null = null;
    try {
      const listRes = await fetch(listUrl, {
        headers,
        signal: AbortSignal.timeout(5_000),
      });
      if (listRes.ok) list = (await listRes.json()) as { results?: Array<{ pk?: number }> };
    } catch {
      // list stays null; the lookup failure is reported below.
    }
    const pk = list?.results?.[0]?.pk;
    if (typeof pk === "number") {
      const patch = await fetch(`${apiBase}/managed/blueprints/${pk}/`, {
        method: "PATCH",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ content: yaml }),
        signal: AbortSignal.timeout(10_000),
      });
      if (patch.ok) return;
      throw new Error(`authentik found the existing blueprint but rejected the update (PATCH returned HTTP ${patch.status})`);
    }
    if (list === null) {
      throw new Error(
        `authentik rejected the blueprint POST (HTTP ${res.status}) and listing existing blueprints for the update fallback failed`,
      );
    }
    throw new Error(
      `authentik rejected the blueprint POST (HTTP ${res.status}) and no existing blueprint named '${BLUEPRINT_NAME}' was found to update`,
    );
  }
  throw new Error(`authentik's blueprint API returned HTTP ${res.status}`);
}

export async function afterInstall(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "waitForApp", message: "Waiting for Authentik to start" },
    { id: "uploadBlueprint", message: "Registering the SSO blueprint" },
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

  // 2. LDAP directory access is opt-in (enable_ldap install question). With it
  // off, authentik serves OAuth sign-in only — nothing to configure or verify.
  if (ctx.inputs.enable_ldap !== true) {
    ctx.log(`Authentik web:      ${ctx.baseUrl}`);
    ctx.log("LDAP directory access is disabled. Turn on 'Enable LDAP directory access' in this app's Settings tab and re-run 'Setup Authentik SSO Hub' if you want LDAP clients (TrueNAS Directory Services, for example) to use authentik as their user directory.");
    ctx.log("OAuth2 clients will be created on-demand when spokes connect");
    await ctx.emitCheckpoint("reportDetails");
    return;
  }

  // ctx.baseUrl is the TrueNAS-assigned URL (includes port), used identically across all hooks in the catalog.
  // Kept as the server root (trailing-slash trimmed) for the LDAP endpoint
  // reported below; the SSO issuer itself is resolved by spokes from the
  // installed authentik URL at read-time.
  const authentikHost = ctx.baseUrl.replace(/\/+$/, "");
  const base = authentikHost;

  // 3. Read the bootstrap token back from the app values — the blueprint
  // upload and API verification calls below authenticate with it.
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

  const apiBase = `${ctx.baseUrl}/api/v3`;
  const apiHeaders = { Authorization: `Bearer ${token}` };

  // 4. Register the SSO blueprint through authentik's managed-blueprint API.
  // The YAML is stored inline in authentik's database, so nothing on the host
  // needs to be mounted and the image's bundled blueprints stay intact.
  //
  // Bind password precedence:
  // 1. The "LDAP bind password" answer (question input), so the owner's own
  //    word is what LDAP clients sign in with.
  // 2. The password from the blueprint authentik already holds, when the
  //    answer is missing (a re-run from the card has no inputs) — rotating it
  //    would break every directory bind already configured.
  // 3. A freshly generated password, only when authentik reports it holds no
  //    stored password.
  const questionPassword = typeof ctx.inputs.ldap_bind_password === "string"
    ? ctx.inputs.ldap_bind_password.trim()
    : "";
  const lookup = await existingBindPassword(apiBase, apiHeaders);
  if (lookup.status === "failed" && !questionPassword) {
    // Never generate over an unknown stored state: without the question
    // answer there is no way to know whether authentik already serves a
    // bound directory, and silently rotating the password breaks it.
    ctx.fail("Couldn't read the existing LDAP bind password from authentik, and no LDAP bind password question was answered. Fix authentik's API and re-run, or provide the LDAP bind password in this app's Setup steps.", [
      { label: "Blueprint", value: BLUEPRINT_NAME },
      { label: "Reason", value: lookup.detail },
    ]);
  }
  if (lookup.status === "failed" && questionPassword) {
    ctx.log(
      `The stored LDAP bind password could not be read (${lookup.detail}), so authentik's current password is unknown. This run sets the bind password to the one the owner entered in this app's Setup steps; if authentik previously served a different password, directory clients bound to it must be updated to the new one.`,
    );
  }
  const storedPassword = lookup.status === "found" ? lookup.password ?? "" : "";
  let bindPassword = questionPassword || storedPassword || randomBytes(24).toString("base64url");
  if (questionPassword && storedPassword && questionPassword !== storedPassword) {
    // Rotating the password breaks every client already bound to the old one,
    // so confirm the owner meant it before authentik applies it.
    ctx.log("The answered bind password differs from the stored one. Rotating it will break every LDAP client already bound to authentik until they are updated to the new password.");
    let rotation: string;
    try {
      const answers = await ctx.askForInputs(
        [{
          type: "question",
          id: "ldap_bind_password_rotation",
          question: {
            question: "Rotate the LDAP bind password?",
            type: "select",
            key: "ldapBindPasswordRotation",
            required: true,
            options: [
              { text: "Keep the new password I entered — any clients bound to the old password must be updated", value: "rotate" },
              { text: "Keep the existing stored password instead", value: "keep" },
            ],
          },
        }],
        {
          title: "Confirm LDAP bind password rotation",
          description: "The password you entered differs from the one authentik already uses. Directory clients keep the password they were bound with, so rotating it locks them out until you update them.",
        },
      );
      rotation = answers.ldap_bind_password_rotation as string;
    } catch (error) {
      ctx.fail("The LDAP bind password rotation was not answered, so it can't be applied. Re-run 'Setup Authentik SSO Hub' to answer it.", [{ label: "Reason", value: String(error) }]);
    }
    if (rotation !== "rotate") {
      bindPassword = storedPassword;
      ctx.log("Rotation declined: keeping the stored LDAP bind password.");
    }
  }
  try {
    await uploadBlueprint(apiBase, apiHeaders, buildBlueprint({ bindPassword, authentikHost }));
  } catch (error) {
    ctx.fail("Couldn't register the SSO blueprint with authentik", [
      { label: "Blueprint", value: BLUEPRINT_NAME },
      { label: "Error", value: String(error) },
    ]);
  }
  ctx.log(`Blueprint '${BLUEPRINT_NAME}' registered with authentik`);
  await ctx.emitCheckpoint("uploadBlueprint");

  // 5. Verify the blueprint was reconciled by polling for the LDAP outpost. Instead of
  // a blind sleep, we wait until the outpost appears in the API (up to a timeout).

  ctx.log("Polling for LDAP outpost creation (blueprint reconciliation)");
  const reconciliationTimeout = 120_000; // outpost container pull can take a while
  const pollInterval = 2_000;
  const deadline = Date.now() + reconciliationTimeout;
  let outpostFound = false;
  while (Date.now() < deadline) {
    let res: Response;
    try {
      res = await fetch(
        `${apiBase}/outposts/?name=${encodeURIComponent(OUTPOST_NAME)}`,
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
    // A 401/403 means the bootstrap token is being rejected — fail loudly
    // instead of polling to the deadline. (Outside the try/catch so ctx.fail's
    // throw isn't swallowed.)
    if (res.status === 401 || res.status === 403) {
      // An authorization decision from authentik's own API is not a
      // "not provisioned yet" state.
      // Should not happen: the token was accepted on the API calls just
      // above. Failing now beats polling for 120 s and ending in the soft
      // "outpost unconfirmed" warning, which would hide an auth error.
      ctx.fail(
        `Authentik rejected its API token (HTTP ${res.status}). Re-run 'Setup Authentik SSO Hub' to retry.`,
        [
          { label: "HTTP status", value: String(res.status) },
          { label: "Token source", value: "authentik AUTHENTIK_BOOTSTRAP_TOKEN" },
        ],
      );
    }
    await ctx.sleep(pollInterval);
  }
  const outpostWarning = outpostFound
    ? ""
    : " The LDAP outpost was not confirmed via the API within the polling window; it may still be provisioning (the first run pulls the outpost container). If it hasn't appeared after a few minutes, re-run 'Setup Authentik SSO Hub' to verify again.";
  if (!outpostFound) {
    ctx.log(`WARNING:${outpostWarning}`);
  }

  // 6. Report the connection details the user needs to point LDAP clients at authentik.
  // The bind password is not logged here: it is the owner's "LDAP bind
  // password" answer, which the app's Settings tab shows (hidden until the
  // owner reveals it). The checkpoint carries everything else.
  const hostname = base.replace(/^https?:\/\//, "").split(":")[0];
  ctx.log(`Authentik web:      ${ctx.baseUrl}`);
  ctx.log(`LDAP hostname:      ${hostname}`);
  ctx.log(`Base DN:            ${LDAP_BASE_DN}`);
  ctx.log(`Bind DN:            ${LDAP_BIND_DN}`);
  ctx.log("For example, TrueNAS (Credentials > Directory Services > Configure LDAP): Hostname, Base DN, Bind DN and Bind password are the four basic fields; leave Enable on. The advanced Encryption Mode adds TLS. Any other LDAP client enters the same values.");
  ctx.log("OAuth2 clients will be created on-demand when spokes connect");
  await ctx.emitCheckpoint(
    "reportDetails",
    `Point your LDAP client at: Hostname ${hostname}, Base DN ${LDAP_BASE_DN}, Bind DN ${LDAP_BIND_DN}, and the LDAP bind password from this app's Setup steps. Example — TrueNAS: Credentials > Directory Services > Configure LDAP, with those same four values.${outpostWarning}`,
  );
}
