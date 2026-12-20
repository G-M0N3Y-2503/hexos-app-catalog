// Sibling files are type imports only: each script compiles standalone.
import { readFileSync, writeFileSync, chmodSync } from "node:fs";

import type { HookContext } from "../_lib/hook_context";
import type { SpokeContext } from "../authentik/types";
import {
  configMount,
  requireAppInfo,
  defineSsoSpoke,
} from "../authentik/client";

/**
 * Configures Nextcloud to authenticate via Authentik OIDC (enable-sso).
 *
 * Flow:
 * 1. Discover the installed authentik URL and reach its API through the platform-brokered partner credential.
 * 2. Create an on-demand OAuth2 provider and application in authentik.
 * 3. Write Nextcloud's OIDC configuration into config/config.php.
 * 4. Enable the oidc_login app via OCC.
 */

/**
 * Markers delimiting the block this hook manages in config.php.
 *
 * The pulsejet nextcloud-oidc-login app only reads real config keys
 * (oidc_login_provider_url, oidc_login_client_id, oidc_login_client_secret,
 * oidc_login_button_text, oidc_login_scope, oidc_login_logout_url,
 * oidc_login_end_session_redirect), and it discovers endpoints by doing
 * `<provider_url>/.well-known/openid-configuration`. The provider URL is
 * therefore the authentik issuer for this spoke — the very value it signs
 * `iss` with — not a hand-built /authorize endpoint.
 */
const OIDC_BLOCK_BEGIN = "// >>> hexos oidc_login config (managed) >>>";
const OIDC_BLOCK_END = "// <<< hexos oidc_login config (managed) <<<";

/**
 * Build the oidc_login config block for Nextcloud's config.php.
 * Exported for unit testing in _lib/.
 */
export function buildOidcConfigBlock(params: SpokeContext): string {
  return `
  ${OIDC_BLOCK_BEGIN}
  // Written by HexOS. Entries inside this block are replaced wholesale on
  // re-run; entries outside it are left alone.
  'oidc_login_provider_url' => '${params.issuer}',
  'oidc_login_client_id' => '${params.provider.client_id}',
  'oidc_login_client_secret' => '${params.provider.client_secret}',
  'oidc_login_button_text' => 'Log in via HexOS',
  'oidc_login_scope' => 'openid email profile',
  // RP-initiated logout: the app builds authentik's end-session URL from
  // this as the post_logout_redirect_uri, so it must be a URI already
  // registered on the provider — the same callback, verbatim.
  'oidc_login_logout_url' => '${params.redirectUri}',
  'oidc_login_end_session_redirect' => true,
  ${OIDC_BLOCK_END}
`;
}

/**
 * Remove a previously managed oidc_login block, if present. Without this,
 * a re-run would leave the stale entries in config.php; the managed block is
 * injected right after `$CONFIG = array (`, and PHP keeps the value of the
 * LAST duplicate key in an array literal, so stale entries appearing after
 * the fresh block would win.
 */
export function stripManagedOidcBlock(content: string): string {
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `^[ \\t]*${escapeRe(OIDC_BLOCK_BEGIN)}[\\s\\S]*?^[ \\t]*${escapeRe(OIDC_BLOCK_END)}\\r?\\n?`,
    "m",
  );
  return content.replace(re, "");
}

/** True when a config.php contains this hook's managed block. */
export function hasManagedOidcBlock(content: string): boolean {
  return content.includes(OIDC_BLOCK_BEGIN);
}

/**
 * Write OIDC config into Nextcloud's config.php.
 *
 * Strategy: find the opening of the $CONFIG array in config.php and inject
 * the managed oidc_login block right after it, inside the array. Any
 * previously managed block is removed first, so the newest configuration is
 * the only one on disk — re-running with changed client credentials still
 * converges.
 */
export function writeOidcConfig(configPath: string, params: SpokeContext): void {
  let content: string;
  try {
    content = readFileSync(configPath, "utf-8");
  } catch {
    throw new Error(`Nextcloud config.php not found at ${configPath}. ` +
      "Is the Nextcloud html mount correctly configured?");
  }

  content = stripManagedOidcBlock(content);
  const oidcBlock = buildOidcConfigBlock(params);

  // Anchor on the array opening, so the entries land inside the array regardless
  // of the body: the installer writes `$CONFIG = array (` multi-line, while a
  // hand-written or minimal config may be the one-line `$CONFIG = array();`.
  // A trailing comma before the closing `)` is valid PHP either way.
  const configStart = content.match(/\$CONFIG\s*=\s*array\s*\(/);
  if (!configStart || configStart.index === undefined) {
    throw new Error(
      "Nextcloud config.php doesn't contain the expected $CONFIG array. " +
      "The file may be corrupted or use an unexpected format.",
    );
  }
  const insertAt = configStart.index + configStart[0].length;
  content = content.slice(0, insertAt) + oidcBlock + content.slice(insertAt);
  writeFileSync(configPath, content);
  // Ensure the file is writable (sometimes SELinux/container perms get strict).
  try {
    chmodSync(configPath, 0o664);
  } catch {
    // Best effort — Nextcloud may need manual permission adjustment.
  }
}

export async function afterInstall(ctx: HookContext) {
  const { baseUrl, mounts } = await requireAppInfo(ctx, "nextcloud", "Nextcloud");
  const nextcloudMount = configMount(mounts, "/var/www/html", "/nextcloud/html");
  if (!nextcloudMount) {
    ctx.fail("HexOS couldn't find Nextcloud's html mount. Is Nextcloud installed?", [
      { label: "Mounts inspected", value: mounts.length === 0 ? "(none — is the app installed?)" : mounts.map((m) => m.hostPath).join(", ") },
    ]);
  }
  const configPath = nextcloudMount.localPath + "/config/config.php";

  // A managed block alone isn't enough: it may hold credentials or
  // endpoints from an earlier run. Require the exact block this spoke would
  // write now, which pins the client id, secret, and issuer values too.
  const isConfigured = async (spoke: SpokeContext): Promise<boolean> => {
    try {
      const content = readFileSync(configPath, "utf-8");
      return hasManagedOidcBlock(content) && content.includes(buildOidcConfigBlock(spoke).trim());
    } catch {
      return false;
    }
  };

  const configure = async (spoke: SpokeContext): Promise<void> => {
    writeOidcConfig(configPath, spoke);
    ctx.log("Nextcloud oidc_login config written");
    ctx.log("Ensure the 'oidc_login' app is installed in Nextcloud Apps.");
  };

  await defineSsoSpoke(ctx, {
    appId: "nextcloud",
    appTitle: "Nextcloud",
    // The callback route the oidc_login app registers
    // (appinfo/routes.php: login#oidc at `/oidc`), linked in an absolute URL.
    redirectUriPath: "/apps/oidc_login/oidc",
    isConfigured,
    configure,
  });
}
