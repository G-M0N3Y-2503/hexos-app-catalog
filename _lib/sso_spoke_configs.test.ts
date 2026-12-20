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
