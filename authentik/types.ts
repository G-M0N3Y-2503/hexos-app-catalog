// Shared SSO type definitions for the authentik hub-and-spoke architecture.
// Type-only: nothing that the spokes need to runtime-import.

/**
 * The OIDC endpoints authentik reported for one spoke.
 *
 * Read back from authentik's own `setup_urls` action rather than rebuilt from
 * an issuer base — spokes never hardcode authentik's internal paths, so a
 * layout change upstream surfaces in the hub instead of as 404s in each app.
 */
export interface AuthentikOidcEndpoints {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint: string;
  endSessionEndpoint: string;
  /** The discovery document for this provider — one URL most OIDC clients consume as-is. */
  discoveryUrl: string;
}

export interface AuthentikProvider {
  /** Numeric primary key — the ID the application endpoint links the provider with. */
  pk: number;
  name: string;
  client_id: string;
  client_secret: string;
  /**
   * Strict-mode redirect URIs. Absent on some API responses; `createSsoApp`
   * treats a mismatch or absence against the spoke's redirect URI as drift
   * and PATCHes the provider back to its registered value.
   */
  redirect_uris?: Array<{ matching_mode: string; url: string }>;
}

export interface AuthentikApplication {
  name: string;
  slug: string;
  /** PK of the linked provider, or `null` while the application has none. */
  provider?: number | null;
}

/**
 * Configuration for creating an on-demand SSO spoke in authentik.
 *
 * The provider/application pair is the unit authentik cares about: a provider
 * serves no OIDC endpoints until an application links to it.
 */
export interface SpokeSsoConfig {
  /** authentik provider name — unique across all providers, so it doubles as the lookup key. */
  providerName: string;
  /** Human-facing name used in logs and checkpoint messages (e.g. "Jellyfin"). */
  providerDisplay: string;
  /** Application slug (`<appId>-app`); also the OIDC path prefix authentik serves this spoke under. */
  appSlug: string;
  /**
   * Redirect URI the app will send. Registered on the provider with
   * `matching_mode: "strict"`, so it must match the app exactly.
   */
  redirectUri: string;
}

/** Result of creating (or reusing) an SSO spoke in authentik. */
export interface SpokeSsoResult {
  provider: AuthentikProvider;
  application: AuthentikApplication;
}

/** Context passed to configure/verify callbacks — the created spoke + where to wire it into. */
export interface SpokeContext {
  provider: AuthentikProvider;
  /**
   * authentik's origin (scheme://host[:port], no trailing slash).
   * Only for assets that are not part of the OIDC surface, e.g. its favicon.
   */
  baseUrl: string;
  /**
   * The OIDC issuer for this spoke, exactly as authentik signs the `iss` claim.
   * It is per-provider (`<baseUrl>/application/o/<appSlug>/`) and so is not a
   * substitute for `baseUrl` in URLs outside the OIDC flow.
   */
  issuer: string;
  /** The endpoints authentik reported for `provider` — see `AuthentikOidcEndpoints`. */
  oidc: AuthentikOidcEndpoints;
  /** The target app's URL — resolved by the spoke helper. */
  appUrl: string;
  /**
   * The OIDC redirect URI for this spoke. Computed by the helper from
   * `redirectUriPath` (appended to appUrl) or a full `redirectUri` override.
   */
  redirectUri: string;
}
