// Blueprint YAML builder for the optional LDAP directory outpost.
//
// Emitted by authentik_hook.ts and uploaded inline to authentik's managed
// blueprint API (POST /api/v3/managed/blueprints/ with path: "" and the YAML
// as content), so authentik stores it in its own database and applies it —
// no host folder or AUTHENTIK_BLUEPRINTS_DIR override is involved. Every entry
// is keyed by a stable identifier and cross-referenced with !KeyOf, so
// re-importing the same blueprint converges instead of duplicating.

/** Directory base DN served by the LDAP provider. Single source of truth: the
 * blueprint emits it and the hook reports it, so the two can't drift. */
export const LDAP_BASE_DN = "dc=ldap,dc=goauthentik,dc=io";
/** Bind DN of the LDAP service account clients sign in as. */
export const LDAP_BIND_DN = `cn=ldapservice,ou=users,${LDAP_BASE_DN}`;
/** Identifier of the managed blueprint uploaded by authentik_hook.ts. The
 * template and the hook's API lookups share it, so they can't drift. */
export const BLUEPRINT_NAME = "hexos-ldap";
/** Identifier of the outpost the blueprint creates; the hook polls for it by
 * this name. */
export const OUTPOST_NAME = "hexos-ldap-outpost";

export interface BlueprintParams {
  /** Bind password for the ldapservice token — generated once by the hook. */
  bindPassword: string;
  /** Authentik's own origin (e.g. http://192.168.1.10:30140) the outpost dials home to. */
  authentikHost: string;
}

export function buildBlueprint(params: BlueprintParams): string {
  const { bindPassword, authentikHost } = params;
  return `version: 1
entries:
  # Role — lets the service account search the full directory over LDAP.
  - model: authentik_rbac.role
    identifiers:
      name: hexos-ldap-search
    attrs:
      name: HexOS LDAP Search
      permissions:
        - authentik_providers_ldap.search_full_directory

  # Service account — the identity LDAP clients (TrueNAS's Directory Services,
  # or any RFC 2307 client) bind as for directory searches.
  - model: authentik_core.user
    identifiers:
      username: ldapservice
    attrs:
      name: LDAP Service Account
      type: service_account
      roles:
        - !KeyOf hexos-ldap-search

  # App-password token — the credential LDAP clients bind with. The hook generates
  # the key on the first run, reuses it on re-runs, and rotates it only when
  # the owner supplies a new one.
  - model: authentik_core.token
    identifiers:
      identifier: hexos-ldap-bind
    attrs:
      intent: app_password
      user: !KeyOf ldapservice
      key: ${JSON.stringify(bindPassword)}
      expiring: false

  # LDAP provider — serves the directory. base_dn is set explicitly so the
  # reported bind DN can never drift from what the outpost serves.
  - model: authentik_providers_ldap.ldapprovider
    identifiers:
      name: ${BLUEPRINT_NAME}
    attrs:
      name: HexOS LDAP
      base_dn: ${LDAP_BASE_DN}

  # Docker service connection — the outpost runs as a container on this host.
  - model: authentik_outposts.dockerserviceconnection
    identifiers:
      name: hexos-ldap-docker
    attrs:
      local: true
      url: unix:///var/run/docker.sock

  # LDAP outpost — the LDAP server itself (host port 389 when docker_map_ports
  # is on, which is the chart's default).
  - model: authentik_outposts.outpost
    identifiers:
      name: ${OUTPOST_NAME}
    attrs:
      type: ldap
      service_connection: !KeyOf hexos-ldap-docker
      providers:
        - !KeyOf hexos-ldap
      config:
        # authentik_host is quoted so a host with YAML-significant characters
        # (a port ":", "#" etc.) stays a single scalar.
        authentik_host: ${JSON.stringify(authentikHost)}
        docker_map_ports: true
`;
}