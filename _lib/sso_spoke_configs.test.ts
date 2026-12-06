import { expect, test } from "bun:test";
import type { SpokeContext } from "../authentik/types";
import { buildOidcConfig as buildJellyfinConfig } from "../jellyfin/jellyfin_sso";
import { buildOidcConfig as buildImmichConfig } from "../immich/immich_sso";
import { buildOidcConfigBlock as buildNextcloudConfig } from "../nextcloud/nextcloud_sso";

/**
 * Cross-app SSO spoke config tests. This file intentionally spans several
 * apps' SSO builders because they all share one contract (SpokeContext in
 * authentik/types.ts). If SSO is removed for an app (jellyfin / immich /
 * nextcloud), remove its import, fixture tweaks, and tests from this file
 * in the same commit.
 */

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
    } else {
      unparsed.push(trimmed);
    }
  }
  return { entries, unparsed };
}

/**
 * A representative SpokeContext for testing — the shape `runSsoFlow()` builds
 * from authentik's `setup_urls`: the origin on `baseUrl`, a per-provider
 * `issuer`, and the app-scoped paths behind it.
 */
const AUTHENTIK = "https://sso.example.com";
const spoke: SpokeContext = {
  provider: {
    pk: 1,
    name: "truenas-jellyfin",
    client_id: "abc-123-client-id",
    client_secret: "abc-123-client-secret",
  },
  baseUrl: AUTHENTIK,
  issuer: `${AUTHENTIK}/application/o/jellyfin-app/`,
  oidc: {
    authorizationEndpoint: `${AUTHENTIK}/application/o/authorize/`,
    tokenEndpoint: `${AUTHENTIK}/application/o/token/`,
    userinfoEndpoint: `${AUTHENTIK}/application/o/userinfo/`,
    endSessionEndpoint: `${AUTHENTIK}/application/o/jellyfin-app/end-session/`,
    discoveryUrl: `${AUTHENTIK}/application/o/jellyfin-app/.well-known/openid-configuration`,
  },
  appUrl: "http://jellyfin.example.com:8096",
  redirectUri: "http://jellyfin.example.com:8096/oauth/oidc",
};

/**
 * Derive a sibling spoke's context for a different app: authentik's shared
 * origin and app-agnostic endpoints, with the slug-scoped issuer/end-session
 * paths re-pointed and the per-app fields set explicitly.
 */
function forApp(
  slug: string,
  overrides: Pick<SpokeContext, "provider" | "appUrl" | "redirectUri">,
): SpokeContext {
  const appPath = `${AUTHENTIK}/application/o/${slug}`;
  return {
    ...overrides,
    baseUrl: AUTHENTIK,
    issuer: `${appPath}/`,
    oidc: {
      ...spoke.oidc,
      endSessionEndpoint: `${appPath}/end-session/`,
      discoveryUrl: `${appPath}/.well-known/openid-configuration`,
    },
  };
}

test("jellyfin buildOidcConfig produces correct shape", () => {
  const config = buildJellyfinConfig(spoke);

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

test("immich buildOidcConfig produces correct shape", () => {
  const immichSpoke = forApp("immich-app", {
    provider: { ...spoke.provider, pk: 2, name: "truenas-immich" },
    appUrl: "http://immich.example.com:2283",
    redirectUri: "http://immich.example.com:2283/web/auth/openid-form",
  });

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

test("nextcloud buildOidcConfigBlock produces correct PHP", () => {
  const ncSpoke = forApp("nextcloud-app", {
    provider: { ...spoke.provider, pk: 3, name: "truenas-nextcloud" },
    appUrl: "http://cloud.example.com",
    redirectUri: "http://cloud.example.com/login",
  });

  const block = buildNextcloudConfig(ncSpoke);

  // Parse the emitted PHP into key/value pairs; every line must match the
  // expected 'key' => 'value', shape.
  const { entries, unparsed } = parsePhpBlock(block);
  expect(unparsed).toEqual([]);

  // Client credentials
  expect(entries.get("oidc_login_client_id")).toBe("abc-123-client-id");
  expect(entries.get("oidc_login_secret")).toBe("abc-123-client-secret");

  // Authorization endpoint
  expect(entries.get("oidc_login_provider_endpoint")).toBe("https://sso.example.com/application/o/authorize/");

  // Button label
  expect(entries.get("oidc_login_login_button_label")).toBe("Log in via HexOS");

  // Logout redirect embeds the URL-encoded redirect URI
  expect(entries.get("oidc_login_logout_redirect")).toBe(
    `https://sso.example.com/application/o/authorize/?client_id=abc-123-client-id` +
    `&redirect_uri=${encodeURIComponent("http://cloud.example.com/login")}` +
    `&response_type=code&prompt=logout`,
  );
});

test("all builders use spoke.redirectUri (not hardcoded paths)", () => {
  // Change the redirect URI and verify it flows through
  const customSpoke: SpokeContext = {
    ...spoke,
    redirectUri: "https://custom.example.com/callback",
  };

  const jf = buildJellyfinConfig(customSpoke);
  expect(jf.redirectUri).toBe("https://custom.example.com/callback");
  expect(jf.callbackUri).toBe("https://custom.example.com/callback");

  const nc = buildNextcloudConfig(customSpoke);
  expect(nc).toContain(`redirect_uri=${encodeURIComponent("https://custom.example.com/callback")}`);
});
