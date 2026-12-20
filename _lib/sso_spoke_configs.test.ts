import { expect, test } from "bun:test";
import type { SpokeContext } from "../authentik/types";
import { buildOidcConfig as buildImmichConfig } from "../immich/immich_sso";

/**
 * App-specific SSO config tests. Each spoke's builder shares one contract
 * (SpokeContext in authentik/types.ts), so the builders live side by side:
 * if SSO is removed for an app (immich / jellyfin / nextcloud), remove its
 * import, fixtures, and tests from this file in the same commit.
 */

const AUTHENTIK = "https://sso.example.com";

const CLIENT = {
  client_id: "abc-123-client-id",
  client_secret: "abc-123-client-secret",
};

/**
 * Build a SpokeContext for one app — the shape `defineSsoSpoke()` builds
 * from authentik's `setup_urls`: authentik's shared origin, a slug-scoped
 * issuer and per-app paths, plus the app's own URLs.
 */
function spokeFor(
  slug: string,
  app: { pk: number; name: string; appUrl: string; redirectUri: string },
): SpokeContext {
  const appPath = `${AUTHENTIK}/application/o/${slug}`;
  return {
    provider: { pk: app.pk, name: app.name, ...CLIENT },
    baseUrl: AUTHENTIK,
    issuer: `${appPath}/`,
    oidc: {
      authorizationEndpoint: `${AUTHENTIK}/application/o/authorize/`,
      tokenEndpoint: `${AUTHENTIK}/application/o/token/`,
      userinfoEndpoint: `${AUTHENTIK}/application/o/userinfo/`,
      endSessionEndpoint: `${appPath}/end-session/`,
      discoveryUrl: `${appPath}/.well-known/openid-configuration`,
    },
    appUrl: app.appUrl,
    redirectUri: app.redirectUri,
  };
}

const IM_MICH_APP = {
  pk: 2,
  name: "truenas-immich",
  appUrl: "http://immich.example.com:2283",
  redirectUri: "http://immich.example.com:2283/web/auth/openid-form",
};

test("immich buildOidcConfig produces correct shape", () => {
  const immichSpoke = spokeFor("immich-app", IM_MICH_APP);

  const config = buildImmichConfig(immichSpoke);

  // Identity
  expect(config.label).toBe("HexOS");
  expect(config.issuer).toBe(`${AUTHENTIK}/application/o/immich-app/`);

  // Client credentials
  expect(config.client_id).toBe("abc-123-client-id");
  expect(config.client_secret).toBe("abc-123-client-secret");

  // OIDC endpoints
  expect(config.authorization_endpoint).toBe("https://sso.example.com/application/o/authorize/");
  expect(config.token_endpoint).toBe("https://sso.example.com/application/o/token/");
  expect(config.userinfo_endpoint).toBe("https://sso.example.com/application/o/userinfo/");
  expect(config.end_session_endpoint).toBe("https://sso.example.com/application/o/immich-app/end-session/");

  // Auth settings
  expect(config.scope).toBe("openid email profile");
  expect(config.use_pkce).toBe(true);
  expect(config.create_user).toBe(true);

  // Logo comes from authentik's origin, not the per-provider issuer path
  expect(config.logo_url).toBe("https://sso.example.com/static/favicon-96x96.png");
});

import { buildOidcConfig as buildJellyfinConfig } from "../jellyfin/jellyfin_sso";

const JELLYFIN_APP = {
  pk: 1,
  name: "truenas-jellyfin",
  appUrl: "http://jellyfin.example.com:8096",
  redirectUri: "http://jellyfin.example.com:8096/oauth/oidc",
};

test("jellyfin buildOidcConfig produces correct shape", () => {
  const config = buildJellyfinConfig(spokeFor("jellyfin-app", JELLYFIN_APP));

  // Identity
  expect(config.displayName).toBe("Authentik");
  expect(config.enable).toBe(true);

  // Client credentials from spoke
  expect(config.clientId).toBe("abc-123-client-id");
  expect(config.clientSecret).toBe("abc-123-client-secret");

  // OIDC endpoints from spoke
  expect(config.authorizationEndpoint).toBe("https://sso.example.com/application/o/authorize/");
  expect(config.tokenEndpoint).toBe("https://sso.example.com/application/o/token/");
  expect(config.userInfoEndpoint).toBe("https://sso.example.com/application/o/userinfo/");
  expect(config.metadataAddress).toBe(`${AUTHENTIK}/application/o/jellyfin-app/.well-known/openid-configuration`);

  // Redirect URI from spoke (not manually constructed)
  expect(config.redirectUri).toBe("http://jellyfin.example.com:8096/oauth/oidc");
  expect(config.callbackUri).toBe("http://jellyfin.example.com:8096/oauth/oidc");

  // Logout uses the app URL
  expect(config.logoutUri).toBe("http://jellyfin.example.com:8096/Users/Login/Logout?returnTo=/");

  // Protocol settings
  expect(config.scope).toBe("openid email name");
  expect(config.response_type).toBe("code");
  expect(config.grant_type).toBe("authorization_code");
});

import {
  buildOidcConfigBlock as buildNextcloudConfig,
  stripManagedOidcBlock,
  hasManagedOidcBlock,
} from "../nextcloud/nextcloud_sso";

/**
 * Parse an emitted PHP config block (one `'key' => 'value',` per line) into
 * entries. Returns the parsed map plus any lines that don't match the
 * expected shape, so a format change surfaces as a specific test failure
 * instead of silently passing.
 */
function parsePhpBlock(block: string): {
  entries: Map<string, string>;
  unparsed: string[];
} {
  const entries = new Map<string, string>();
  const unparsed: string[] = [];
  for (const line of block.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^'(.+)' => '(.*)',$/);
    if (m) {
      entries.set(m[1], m[2]);
      continue;
    }
    const b = trimmed.match(/^'(.+)' => (true|false),$/);
    if (b) {
      entries.set(b[1], b[2]);
      continue;
    }
    // Comment and marker lines carry no config entry; ignore them here and
    // assert their presence separately where a test cares.
    if (trimmed.startsWith("//")) continue;
    unparsed.push(trimmed);
  }
  return { entries, unparsed };
}

const NEXTCLOUD_APP = {
  pk: 3,
  name: "truenas-nextcloud",
  appUrl: "http://cloud.example.com",
  redirectUri: "http://cloud.example.com/apps/oidc_login/oidc",
};

test("nextcloud buildOidcConfigBlock produces correct PHP", () => {
  const ncSpoke = spokeFor("nextcloud-app", NEXTCLOUD_APP);

  const block = buildNextcloudConfig(ncSpoke);

  // Managed-block markers delimit the region re-runs replace.
  expect(block).toContain(">>> hexos oidc_login config (managed) >>>");
  expect(block).toContain("<<< hexos oidc_login config (managed) <<<");

  // Parse the emitted PHP into key/value pairs; every non-comment line must
  // match the expected config shape.
  const { entries, unparsed } = parsePhpBlock(block);
  expect(unparsed).toEqual([]);

  // Client credentials
  expect(entries.get("oidc_login_client_id")).toBe("abc-123-client-id");
  expect(entries.get("oidc_login_client_secret")).toBe("abc-123-client-secret");

  // Provider URL is the authentik issuer: the app discovers endpoints via
  // `<provider_url>/.well-known/openid-configuration`.
  expect(entries.get("oidc_login_provider_url")).toBe("https://sso.example.com/application/o/nextcloud-app/");

  // Button label and scopes the OIDC claims actually need
  expect(entries.get("oidc_login_button_text")).toBe("Log in via HexOS");
  expect(entries.get("oidc_login_scope")).toBe("openid email profile");

  // RP-initiated logout points at the registered redirect URI
  expect(entries.get("oidc_login_logout_url")).toBe("http://cloud.example.com/apps/oidc_login/oidc");
  expect(entries.get("oidc_login_end_session_redirect")).toBe("true");

  // No stale pre-fix keys remain
  for (const key of [
    "oidc_login_secret",
    "oidc_login_provider_endpoint",
    "oidc_login_login_button_label",
    "oidc_login_logout_redirect",
    "oidc_login_map_field",
  ]) {
    expect(entries.has(key)).toBe(false);
  }
});

test("nextcloud stripManagedOidcBlock removes only the managed block", () => {
  const ncSpoke = spokeFor("nextcloud-app", NEXTCLOUD_APP);
  const before = "$CONFIG = array (\n  'dbtype' => 'sqlite',\n";
  const content = before + buildNextcloudConfig(ncSpoke) + "\n);";

  const stripped = stripManagedOidcBlock(content);
  // The managed block and its entries are gone; the untouched config around
  // it (allowing for a blank line where the block used to sit) stays.
  expect(stripped).not.toContain("hexos oidc_login config (managed)");
  expect(stripped).not.toContain("oidc_login_");
  expect(stripped).toContain("'dbtype' => 'sqlite',");
  expect(stripped.replace(/\n{2,}/g, "\n")).toBe("$CONFIG = array (\n  'dbtype' => 'sqlite',\n);");
  expect(hasManagedOidcBlock(stripped)).toBe(false);

  // Stripping a re-written config converges: the old block goes, whatever
  // was written after it.
  const rewritten = before + buildNextcloudConfig({
    ...ncSpoke,
    provider: { ...ncSpoke.provider, client_secret: "rotated" },
  }) + "\n);";
  const strippedAgain = stripManagedOidcBlock(rewritten);
  expect(strippedAgain).not.toContain("hexos oidc_login config (managed)");
  expect(strippedAgain).not.toContain("rotated");
  expect(strippedAgain).toContain("'dbtype' => 'sqlite',");
});

test("all builders use spoke.redirectUri (not hardcoded paths)", () => {
  // Change the redirect URI and verify it flows through
  const customRedirect = "https://custom.example.com/callback";
  const base = spokeFor("jellyfin-app", { ...JELLYFIN_APP, redirectUri: customRedirect });

  const jf = buildJellyfinConfig(base);
  expect(jf.redirectUri).toBe(customRedirect);
  expect(jf.callbackUri).toBe(customRedirect);

  const nc = buildNextcloudConfig(spokeFor("nextcloud-app", { ...NEXTCLOUD_APP, redirectUri: customRedirect }));
  expect(nc).toContain(`'oidc_login_logout_url' => '${customRedirect}'`);
});
