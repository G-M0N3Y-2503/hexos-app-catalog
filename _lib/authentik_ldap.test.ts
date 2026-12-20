import { afterEach, expect, test } from "bun:test";

import { buildBlueprint } from "../authentik/blueprint";
import { afterInstall } from "../authentik/authentik_hook";
import type { HookContext } from "./hook_context";

/**
 * Tests for the opt-in LDAP directory path: the blueprint builder's content,
 * and the hook's gating on `enable_ldap` (off by default), its inline
 * managed-blueprint upload, plus password reuse behaviour on re-runs.
 */

const originalFetch = globalThis.fetch;
afterEach(() => {
  // The hook tests below stub global fetch; restore it so sibling test files
  // running in the same process never see the stub.
  globalThis.fetch = originalFetch;
});

interface FetchCall {
  url: string;
  method: string;
  body?: unknown;
}

interface StubOptions {
  /** YAML content the blueprint API list returns, simulating a previous run. */
  existingContent?: string;
  /** Status the POST to the blueprint API answers with (default 200). */
  postStatus?: number;
  /** Status the blueprint list answer returns, simulating a lookup failure. */
  lookupStatus?: number;
  /** Status the PATCH to the blueprint API answers with (default 200). */
  patchStatus?: number;
  /** Make the blueprint list return no existing instances. */
  emptyList?: boolean;
  /** Answer to a bind-password rotation confirmation ("rotate" | "keep"). */
  rotationAnswer?: string;
}

function makeCtx(opts: { inputs?: Record<string, unknown>; stub?: StubOptions } = {}) {
  const logs: string[] = [];
  const emitted: string[] = [];
  const calls: FetchCall[] = [];
  const stub = opts.stub ?? {};

  const ctx: HookContext = {
    inputs: opts.inputs ?? {},
    mounts: [],
    baseUrl: "http://192.168.1.10:30140",
    log: (message: string) => logs.push(message),
    registerCheckpoints: async () => {},
    emitCheckpoint: async (id: string, message?: string) => {
      emitted.push(message ? `${id}:${message}` : id);
    },
    fail: (message: string, details?: unknown) => {
      throw new Error(`fail: ${message}${details === undefined ? "" : ` — ${JSON.stringify(details)}`}`);
    },
    askForInputs: async () => ({ ldap_bind_password_rotation: stub.rotationAnswer ?? "rotate" }),
    getAppValues: async () => ({
      authentik: {
        additional_envs: [
          { name: "AUTHENTIK_BOOTSTRAP_TOKEN", value: "boot-token" },
        ],
      },
    }),
    sleep: async () => {},
    waitForApp: async () => new Response("", { status: 200 }),
  } as unknown as HookContext;

  // Stub fetch with per-URL behaviour: blueprint list/create/update plus the
  // outpost poll (which always reports the outpost as present so the enabled
  // path runs to completion quickly).
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    const method = init?.method ?? "GET";
    let body: unknown;
    if (typeof init?.body === "string") {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    calls.push({ url: href, method, body });

    if (href.includes("/managed/blueprints/")) {
      if (method === "GET") {
        if (stub.lookupStatus !== undefined) {
          return new Response("", { status: stub.lookupStatus });
        }
        // Authentik lists the existing instance whenever one is stored.
        const results = stub.emptyList ? [] : [{ pk: 1, content: stub.existingContent ?? "" }];
        return new Response(JSON.stringify({ results }), { status: 200 });
      }
      if (method === "POST") {
        const status = stub.postStatus ?? 200;
        return new Response(status === 200 ? JSON.stringify({ pk: 2 }) : "", { status });
      }
      if (method === "PATCH") {
        const status = stub.patchStatus ?? 200;
        return new Response(status === 200 ? JSON.stringify({ pk: 1 }) : "", { status });
      }
    }
    if (href.includes("/outposts/")) {
      return new Response(JSON.stringify({ results: [{ pk: 1 }] }), { status: 200 });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;

  return { ctx, logs, emitted, calls };
}

const uploadCalls = (calls: FetchCall[]) =>
  calls.filter((c) => c.url.includes("/managed/blueprints/") && c.method === "POST");

test("blueprint defines all six entries in dependency order with KeyOf refs", () => {
  const yaml = buildBlueprint({ bindPassword: "sekret", authentikHost: "http://host:30140" });

  expect(yaml.startsWith("version: 1")).toBe(true);

  const models = ["authentik_rbac.role", "authentik_core.user", "authentik_core.token",
    "authentik_providers_ldap.ldapprovider", "authentik_outposts.dockerserviceconnection",
    "authentik_outposts.outpost"];
  let cursor = -1;
  for (const model of models) {
    const idx = yaml.indexOf(`model: ${model}`);
    expect(idx).toBeGreaterThan(cursor); // present and in order
    cursor = idx;
  }

  // References and the generated credential all land verbatim.
  expect(yaml).toContain("!KeyOf hexos-ldap-search");
  expect(yaml).toContain("!KeyOf ldapservice");
  expect(yaml).toContain("!KeyOf hexos-ldap-docker");
  expect(yaml).toContain("!KeyOf hexos-ldap\n");
  expect(yaml).toContain('key: "sekret"');
  expect(yaml).toContain(`authentik_host: ${JSON.stringify("http://host:30140")}`);
  expect(yaml).toContain("base_dn: dc=ldap,dc=goauthentik,dc=io");
  expect(yaml).toContain("docker_map_ports: true");
});

test("hook skips LDAP entirely when enable_ldap is not true", async () => {
  for (const inputs of [{}, { enable_ldap: false }]) {
    const { ctx, logs, emitted, calls } = makeCtx({ inputs });
    await afterInstall(ctx);

    // No blueprint upload...
    expect(uploadCalls(calls)).toHaveLength(0);
    // ...no outpost polling...
    expect(calls.some((c) => c.url.includes("/outposts/"))).toBe(false);
    expect(logs.join("\n")).toContain("LDAP directory access is disabled");
    // ...and the web URL is still reported.
    expect(logs.join("\n")).toContain("http://192.168.1.10:30140");
    expect(emitted).toContain("reportDetails");
  }
});

test("hook uploads the blueprint inline and generates a bind password once", async () => {
  const first = makeCtx({ inputs: { enable_ldap: true } });
  await afterInstall(first.ctx);

  const uploads = uploadCalls(first.calls);
  expect(uploads).toHaveLength(1);
  const body = uploads[0].body as { name: string; path: string; enabled: boolean; content: string };
  expect(body.name).toBe("hexos-ldap");
  expect(body.path).toBe(""); // inline blueprint, not a host file
  expect(body.enabled).toBe(true);
  const password = body.content.match(/key:\s*"(\S+)"/)![1];
  expect(password).toBeTruthy();

  // Second run: the API list returns the previous content → same password reused.
  const second = makeCtx({ inputs: { enable_ldap: true }, stub: { existingContent: body.content } });
  await afterInstall(second.ctx);

  const reruns = uploadCalls(second.calls);
  expect(reruns).toHaveLength(1);
  const rerunBody = reruns[0].body as { content: string };
  expect(rerunBody.content).toContain(`key: "${password}"`);
});

test("hook uses the bind password from the question answer", async () => {
  const { ctx, calls } = makeCtx({
    inputs: { enable_ldap: true, ldap_bind_password: "owner-chosen-password" },
  });
  await afterInstall(ctx);

  const body = uploadCalls(calls)[0]!.body as { content: string };
  expect(body.content).toContain('key: "owner-chosen-password"');
});

test("hook keeps the stored password when the re-run has no answer", async () => {
  const first = makeCtx({ inputs: { enable_ldap: true, ldap_bind_password: "pw-one" } });
  await afterInstall(first.ctx);
  const stored = (uploadCalls(first.calls)[0]!.body as { content: string }).content;

  // A re-run from the card carries no question answer: the stored password wins.
  const rerun = makeCtx({ inputs: { enable_ldap: true }, stub: { existingContent: stored } });
  await afterInstall(rerun.ctx);

  const rerunBody = uploadCalls(rerun.calls)[0]!.body as { content: string };
  expect(rerunBody.content).toContain('key: "pw-one"');
});

test("hook round-trips a bind password with YAML-hostile characters", async () => {
  // Unquoted YAML would truncate on '#' or mis-parse on quotes; the emitted
  // double-quoted scalar must survive extraction and re-emit byte-for-byte.
  const secret = 'pa#ss{word} with "quotes" and: colon';
  const first = makeCtx({ inputs: { enable_ldap: true, ldap_bind_password: secret } });
  await afterInstall(first.ctx);
  const stored = (uploadCalls(first.calls)[0]!.body as { content: string }).content;
  expect(stored).toContain(`key: ${JSON.stringify(secret)}`);

  // Reuse path: extraction must recover the exact secret from the stored YAML.
  const rerun = makeCtx({ inputs: { enable_ldap: true }, stub: { existingContent: stored } });
  await afterInstall(rerun.ctx);
  const rerunBody = uploadCalls(rerun.calls)[0]!.body as { content: string };
  expect(rerunBody.content).toContain(`key: ${JSON.stringify(secret)}`);
});

test("hook asks before rotating the password when the answer changes", async () => {
  const first = makeCtx({ inputs: { enable_ldap: true, ldap_bind_password: "pw-old" } });
  await afterInstall(first.ctx);
  const stored = (uploadCalls(first.calls)[0]!.body as { content: string }).content;

  const second = makeCtx({
    inputs: { enable_ldap: true, ldap_bind_password: "pw-new" },
    stub: { existingContent: stored, rotationAnswer: "rotate" },
  });
  await afterInstall(second.ctx);

  const report = second.logs.join("\n");
  expect(report).toContain("The answered bind password differs from the stored one");
  expect(report).toContain("TrueNAS");
  const rerunBody = uploadCalls(second.calls)[0]!.body as { content: string };
  expect(rerunBody.content).toContain('key: "pw-new"');
});

test("hook keeps the stored password when the owner declines the rotation", async () => {
  const first = makeCtx({ inputs: { enable_ldap: true, ldap_bind_password: "pw-old" } });
  await afterInstall(first.ctx);
  const stored = (uploadCalls(first.calls)[0]!.body as { content: string }).content;

  const second = makeCtx({
    inputs: { enable_ldap: true, ldap_bind_password: "pw-new" },
    stub: { existingContent: stored, rotationAnswer: "keep" },
  });
  await afterInstall(second.ctx);

  expect(second.logs.join("\n")).toContain("Rotation declined");
  const rerunBody = uploadCalls(second.calls)[0]!.body as { content: string };
  expect(rerunBody.content).toContain('key: "pw-old"');
});

test("hook fails loudly when the stored password can't be read and no answer is given", async () => {
  // A transient authentik API error must not silently rotate a live bind
  // password: every already-bound directory client would break.
  const ctx = makeCtx({
    inputs: { enable_ldap: true },
    stub: { lookupStatus: 503 },
  });

  await expect(afterInstall(ctx.ctx)).rejects.toThrow("Couldn't read the existing LDAP bind password");
  expect(uploadCalls(ctx.calls)).toHaveLength(0);
});

test("hook proceeds with the answer when the stored password can't be read", async () => {
  const stub = makeCtx({
    inputs: { enable_ldap: true, ldap_bind_password: "owner-chosen-password" },
    stub: { lookupStatus: 503 },
  });
  await afterInstall(stub.ctx);

  const body = uploadCalls(stub.calls)[0]!.body as { content: string };
  expect(body.content).toContain('key: "owner-chosen-password"');
  expect(stub.logs.join("\n")).toContain("could not be read");
});

test("hook falls back to PATCH when the blueprint already exists (409)", async () => {
  const { ctx, calls } = makeCtx({ inputs: { enable_ldap: true }, stub: { postStatus: 409 } });
  await afterInstall(ctx);

  expect(uploadCalls(calls)).toHaveLength(1);
  const patch = calls.find((c) => c.url.includes("/managed/blueprints/") && c.method === "PATCH");
  expect(patch).toBeDefined();
  expect((patch!.body as { content: string }).content).toContain("version: 1");
});

test("hook reports the failing stage when the fallback PATCH is rejected", async () => {
  const { ctx } = makeCtx({
    inputs: { enable_ldap: true },
    stub: { postStatus: 409, patchStatus: 500 },
  });
  await expect(afterInstall(ctx)).rejects.toThrow("rejected the update (PATCH returned HTTP 500)");
});

test("hook reports a failed blueprint lookup instead of the POST status", async () => {
  const { ctx } = makeCtx({
    inputs: { enable_ldap: true, ldap_bind_password: "owner-chosen-password" },
    stub: { postStatus: 400, lookupStatus: 503 },
  });
  await expect(afterInstall(ctx)).rejects.toThrow("listing existing blueprints for the update fallback failed");
});

test("hook reports when no existing blueprint was found to update", async () => {
  const { ctx } = makeCtx({
    inputs: { enable_ldap: true },
    stub: { postStatus: 409, emptyList: true },
  });
  await expect(afterInstall(ctx)).rejects.toThrow("no existing blueprint named 'hexos-ldap' was found to update");
});

test("enabled path polls the outpost by name and reports TrueNAS binding details", async () => {
  const { ctx, logs, calls } = makeCtx({ inputs: { enable_ldap: true } });
  await afterInstall(ctx);

  expect(calls.some((c) => c.url.includes("/outposts/?name=hexos-ldap-outpost"))).toBe(true);
  const report = logs.join("\n");
  expect(report).toContain("LDAP hostname:      192.168.1.10");
  expect(report).toContain("Base DN:            dc=ldap,dc=goauthentik,dc=io");
  expect(report).toContain("Bind DN:            cn=ldapservice,ou=users,dc=ldap,dc=goauthentik,dc=io");
  // The report points at where the password lives; it is never printed itself.
  expect(report).toContain("Bind password");
  expect(report).toContain("Credentials > Directory Services > Configure LDAP");
});

test("enabled path reports the binding details on the UI-visible checkpoint", async () => {
  const { ctx, emitted } = makeCtx({ inputs: { enable_ldap: true } });
  await afterInstall(ctx);

  // The checkpoint message is the channel the user actually sees; logs stay backend-only.
  const report = emitted.find((e) => e.startsWith("reportDetails:"));
  expect(report).toBeDefined();
  expect(report).toContain("Configure LDAP");
  expect(report).toContain("Hostname 192.168.1.10");
  expect(report).toContain("Base DN dc=ldap,dc=goauthentik,dc=io");
  expect(report).toContain("Bind DN cn=ldapservice,ou=users,dc=ldap,dc=goauthentik,dc=io");
  // The checkpoint points at where the password lives and never contains it.
  expect(report).toContain("LDAP bind password from this app's Setup steps");
});