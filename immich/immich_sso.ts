// Sibling files are type imports only: each script compiles standalone.
import type { HookContext } from "../_lib/hook_context";
import type { SpokeContext } from "../authentik/types";
import {
  callAppApi,
  requireAppInfo,
  defineSsoSpoke,
} from "../authentik/client";

/**
 * Configures Immich to authenticate via Authentik OIDC (enable-sso).
 *
 * Flow:
 * 1. Discover the installed authentik URL and reach its API through the platform-brokered partner credential.
 * 2. Create an on-demand OAuth2 provider and application in authentik.
 * 3. Register the OIDC provider in Immich via its Admin API.
 * 4. Verify the OIDC endpoint responds.
 */

/** OIDC authorization callback path in Immich web. */
const CALLBACK_PATH = "/web/auth/openid-form";

/**
 * Ask the user to paste Immich's Admin API Key from Settings (copied from Immich UI).
 *
 * The Admin API Key is auto-generated on first run and shown once in Immich Settings.
 * Immich does not store it in a file the hook can read, so a re-run — or the hook's own
 * retries — asks again rather than replaying an answer from an earlier attempt.
 */
async function getAdminApiKey(ctx: HookContext): Promise<string> {
  const answers = await ctx.askForInputs([
    {
      type: "question",
      id: "admin_api_key",
      question: {
        question: "Immich Admin API Key",
        type: "password",
        key: "adminApiKey",
        required: true,
        description: "Found in Immich Settings → Admin API Key → Copy. If you did not copy it on first run, regenerate one.",
        placeholder: "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      },
    },
  ], {
    title: "Immich Admin API Key",
    description: "Enter the Admin API Key from Immich Settings so this hook can register the OIDC provider.",
  });
  const apiKey = answers.admin_api_key as string;
  if (!apiKey) ctx.fail("Admin API Key was not provided");
  return apiKey;
}

/**
 * Build the OIDC provider config for Immich. Exported for unit testing in _lib/.
 */
export function buildOidcConfig(params: SpokeContext): Record<string, unknown> {
  // The favicon lives on authentik's origin, not behind the per-spoke issuer path.
  const logoUrl = `${params.baseUrl}/static/favicon-96x96.png`;

  return {
    label: "HexOS",
    // The issuer Immich verifies the `iss` claim against — authentik's own value.
    issuer: params.issuer,
    client_id: params.provider.client_id,
    client_secret: params.provider.client_secret,

    // Endpoints as authentik reported them for this spoke — see authentik/client.ts.
    authorization_endpoint: params.oidc.authorizationEndpoint,
    token_endpoint: params.oidc.tokenEndpoint,
    userinfo_endpoint: params.oidc.userinfoEndpoint,
    end_session_endpoint: params.oidc.endSessionEndpoint,

    // Authentication settings.
    scope: "openid email profile",
    ui_locales: true,
    use_pkce: true,
    create_user: true,

    // Immich-specific fields.
    ui_message: "Sign in with HexOS",
    use_immich_token: false,
    logout_redirect: encodeURIComponent(`${params.oidc.endSessionEndpoint}?client_id=${params.provider.client_id}`),
    logo_url: logoUrl,
  };
}

export async function afterInstall(ctx: HookContext) {
  const { baseUrl } = await requireAppInfo(ctx, "immich", "Immich");

  // isConfigured and configure both need the Admin API Key; cache the
  // askForInputs prompt so each run asks the user once. A re-run still
  // asks again (see getAdminApiKey's doc comment).
  let apiKeyPromise: Promise<string> | undefined;
  const getAdminApiKeyOnce = () => (apiKeyPromise ??= getAdminApiKey(ctx));

  const isConfigured = async (spoke: SpokeContext): Promise<boolean> => {
    const apiKey = await getAdminApiKeyOnce();
    const providers = await callAppApi<
      Array<{ ID: string; label: string; issuer: string }>
    >({
      baseUrl: spoke.appUrl,
      method: "GET",
      path: "/api/openid/providers",
      headers: { Authorization: `Bearer ${apiKey}` },
      errorLabel: "Immich",
    }).catch(() => [] as Array<{ ID: string; label: string; issuer: string }>);
    const list = Array.isArray(providers) ? providers : [];
    return list.some((p) => p.label === "HexOS" && p.issuer === spoke.issuer);
  };

  const configure = async (spoke: SpokeContext): Promise<void> => {
    const apiKey = await getAdminApiKeyOnce();
    const oidcConfig = buildOidcConfig(spoke);
    await callAppApi({
      baseUrl: spoke.appUrl,
      method: "POST",
      path: "/api/openid/providers",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: oidcConfig,
      errorLabel: "Immich",
    });
    ctx.log("Immich OIDC provider registered via Admin API");
  };

  await defineSsoSpoke(ctx, {
    appId: "immich",
    appTitle: "Immich",
    redirectUriPath: CALLBACK_PATH,
    configure,
    isConfigured,
  });
}
