// Shared SSO type definitions for the authentik hub-and-spoke architecture.
// Type-only + a few helpers; nothing that the spokes need to runtime-import.

import type { ContextMount } from "../_lib/hook_context";

/**
 * Canonical OIDC endpoints for an authentik issuer.
 *
 * Derived from the issuer base by `discoverOidc()` — spokes never hardcode
 * authentik's internal paths, which is what previously let them drift apart.
 */
export interface AuthentikOidcEndpoints {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint: string;
  jwksEndpoint: string;
  endSessionEndpoint: string;
}

export interface AuthentikProvider {
  /** Numeric primary key — the ID the application endpoint links the provider with. */
  pk: number;
  name: string;
  client_id: string;
  client_secret: string;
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

/** Context passed to configure/verify callbacks — the created spoke + the issuer to wire it into. */
export interface SpokeContext {
  provider: AuthentikProvider;
  application: AuthentikApplication;
  /** Public base URL of authentik (the OIDC issuer), e.g. https://sso.example.com. */
  issuer: string;
  /** Authentik admin API base (issuer + /api/v3) — for provider/application management. */
  apiBase: string;
  /** Per-issuer OIDC discovery document — a single URL most OIDC clients can consume as-is. */
  discoveryUrl: string;
  /** Canonical authentik OIDC endpoints, derived from the issuer. */
  oidc: AuthentikOidcEndpoints;
  /** The target app's URL — resolved by the spoke helper. */
  appUrl: string;
  /**
   * The OIDC redirect URI for this spoke. Computed by the helper from
   * `redirectUriPath` (appended to appUrl) or a full `redirectUri` override.
   */
  redirectUri: string;
}

/** Configuration for the `runSsoFlow()` lifecycle runner. */
export interface RunSsoFlowConfig extends SpokeSsoConfig {
  configureCheckpoint: string;
  verifyCheckpoint: string;
}

/** Strategy for verifying an SSO spoke after configuration. */
export type VerifyStrategy =
  | { skip: true }
  | { custom: (spoke: SpokeContext, ctx: { log: (msg: string) => void }) => Promise<void> };

/** Type guard: narrow VerifyStrategy | undefined to { custom: ... }. */
export function hasCustomVerify(v: VerifyStrategy | undefined): v is { custom: (spoke: SpokeContext, ctx: { log: (msg: string) => void }) => Promise<void> } {
  return v != null && typeof v === "object" && typeof (v as any).custom === "function";
}
