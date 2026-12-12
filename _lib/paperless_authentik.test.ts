import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextMount, HookContext } from "./hook_context";
import { run } from "../paperless-ngx/connect_authentik";

// Paperless-ngx's OIDC login is environment-variable-only (PAPERLESS_SOCIALACCOUNT_PROVIDERS,
// PAPERLESS_APPS), read once at process start with no live API or config file to change it
// instead, so this hook goes through ctx.updateAppValues() rather than a shell/restart dance or a
// settings API. That method's own real effect on a live HexOS instance is unverified - these
// tests only confirm what this hook asks it to do, with the mutator shape updateAppValues.ts
// actually declares: a callback that edits a draft copy of the app's values in place.

const realFetch = globalThis.fetch;
const dirs: string[] = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function certsDir(withToken = true) {
  const dir = mkdtempSync(join(tmpdir(), "authentik-certs-")).replace(/\\/g, "/");
  dirs.push(dir);
  if (withToken) writeFileSync(`${dir}/hexos_widget_token`, "ak_bootstrap_token");
  return dir;
}

function respond(answers: Array<[string, (init?: RequestInit) => Response]>) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = decodeURIComponent(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const match = answers.find(([fragment]) => url.includes(fragment));
    return match ? match[1](init) : new Response("", { status: 503 });
  }) as typeof fetch;
  return calls;
}

function ctx(
  certs: string | undefined,
  authentikUrl: string | undefined,
  appValues: Record<string, unknown>,
  remoteNames: string[] = [],
  authentikRemoteNames: string[] = [],
) {
  const certsMount: ContextMount | undefined = certs
    ? { hostPath: "/mnt/tank/Applications/authentik/certs", containerPath: "/certs", localPath: certs }
    : undefined;
  let updated: Record<string, unknown> | undefined;
  const c = {
    baseUrl: "http://10.0.0.5:30070",
    getInstalledAppUrl: async () => authentikUrl,
    getInstalledAppMounts: async () => (certsMount ? [certsMount] : []),
    readRemoteAddresses: async (appId?: string) => ({ names: appId === "authentik" ? authentikRemoteNames : remoteNames }),
    getAppValues: async () => appValues,
    updateAppValues: async (change: (values: Record<string, unknown>) => void) => {
      const draft = structuredClone(appValues);
      change(draft);
      const changed = JSON.stringify(draft) !== JSON.stringify(appValues);
      updated = draft;
      return changed;
    },
    registerCheckpoints: async () => {},
    emitCheckpoint: async () => {},
    skipCheckpoint: async () => {},
    sleep: async () => {},
    fail: (message: string) => {
      throw new Error(message);
    },
  } as unknown as HookContext;
  return { ctx: c, updated: () => updated };
}

function authentikAndPaperlessFresh() {
  return respond([
    ["/api/token/", () => Response.json({ token: "paperless-session-token" })],
    ["/flows/instances/?slug=default-provider-authorization-implicit-consent", () => Response.json({ results: [{ pk: 11 }] })],
    ["/flows/instances/?slug=default-provider-invalidation-flow", () => Response.json({ results: [{ pk: 22 }] })],
    ["/crypto/certificatekeypairs/?name=", () => Response.json({ results: [{ pk: "cert-pk" }] })],
    ["/propertymappings/provider/scope/?managed=", () => Response.json({ results: [{ pk: "scope-pk" }] })],
    ["/providers/oauth2/?name=", () => Response.json({ results: [] })],
    ["/providers/oauth2/", () => Response.json({ pk: 33 })],
    ["/core/applications/hexos-paperless/", () => new Response("", { status: 404 })],
    ["/core/applications/", () => Response.json({ slug: "hexos-paperless" })],
    ["/api/profile/social_account_providers/", () => Response.json([{ name: "Authentik", login_url: "/accounts/oidc/authentik/login/?process=connect" }])],
  ]);
}

describe("Paperless-ngx's link to Authentik", () => {
  test("creates a provider, writes the env vars through updateAppValues, and keeps other additional_envs", async () => {
    const certs = certsDir();
    const calls = authentikAndPaperlessFresh();
    const appValues = { paperless: { admin_user: "owner", admin_password: "pw123", additional_envs: [{ container: "gotenberg", name: "SOMETHING", value: "else" }] } };
    const { ctx: c, updated } = ctx(certs, "http://10.0.0.5:30140", appValues);

    await run(c);

    const tokenCall = calls.find((call) => call.url.includes("/api/token/"));
    expect(tokenCall?.body).toEqual({ username: "owner", password: "pw123" });

    const providerCall = calls.find((call) => call.method === "POST" && call.url.endsWith("/providers/oauth2/"));
    expect(providerCall?.body).toMatchObject({
      name: "hexos-paperless",
      authorization_flow: 11,
      invalidation_flow: 22,
      grant_types: ["authorization_code", "refresh_token"],
      signing_key: "cert-pk",
      property_mappings: ["scope-pk", "scope-pk", "scope-pk"],
    });
    expect((providerCall?.body as { redirect_uris: Array<{ url: string }> }).redirect_uris[0].url).toBe(
      "http://10.0.0.5:30070/accounts/oidc/authentik/login/callback/",
    );

    const draft = updated() as { paperless: { additional_envs: Array<{ name: string; value: string }> } };
    const envs = draft.paperless.additional_envs;
    expect(envs.some((e) => e.name === "SOMETHING" && e.value === "else")).toBe(true);
    expect(envs.find((e) => e.name === "PAPERLESS_APPS")?.value).toBe("allauth.socialaccount.providers.openid_connect");
    const providers = JSON.parse(envs.find((e) => e.name === "PAPERLESS_SOCIALACCOUNT_PROVIDERS")!.value);
    expect(providers.openid_connect.APPS[0]).toMatchObject({ provider_id: "authentik", name: "Authentik" });
    expect(providers.openid_connect.APPS[0].settings.server_url).toBe("http://10.0.0.5:30140/application/o/hexos-paperless/.well-known/openid-configuration");
  });

  test("replaces a stale PAPERLESS_APPS/PAPERLESS_SOCIALACCOUNT_PROVIDERS pair instead of duplicating it", async () => {
    const certs = certsDir();
    authentikAndPaperlessFresh();
    const appValues = {
      paperless: {
        admin_user: "owner",
        admin_password: "pw123",
        additional_envs: [
          { name: "PAPERLESS_APPS", value: "stale" },
          { name: "PAPERLESS_SOCIALACCOUNT_PROVIDERS", value: "{}" },
        ],
      },
    };
    const { ctx: c, updated } = ctx(certs, "http://10.0.0.5:30140", appValues);

    await run(c);

    const draft = updated() as { paperless: { additional_envs: Array<{ name: string; value: string }> } };
    const names = draft.paperless.additional_envs.map((e) => e.name);
    expect(names.filter((n) => n === "PAPERLESS_APPS").length).toBe(1);
    expect(draft.paperless.additional_envs.find((e) => e.name === "PAPERLESS_APPS")?.value).not.toBe("stale");
  });

  test("fails clearly when Paperless-ngx's own admin credentials don't work", async () => {
    const certs = certsDir();
    respond([["/api/token/", () => new Response("", { status: 401 })]]);
    const appValues = { paperless: { admin_user: "owner", admin_password: "wrong" } };
    const { ctx: c } = ctx(certs, "http://10.0.0.5:30140", appValues);

    await expect(run(c)).rejects.toThrow(/didn't accept its own admin credentials/);
  });

  test("fails clearly when Authentik's default flows are missing", async () => {
    const certs = certsDir();
    respond([
      ["/api/token/", () => Response.json({ token: "paperless-session-token" })],
      ["/flows/instances/", () => Response.json({ results: [] })],
    ]);
    const appValues = { paperless: { admin_user: "owner", admin_password: "pw123" } };
    const { ctx: c } = ctx(certs, "http://10.0.0.5:30140", appValues);

    await expect(run(c)).rejects.toThrow(/default sign-in flows/);
  });

  test("fails clearly, after a wait, when the new settings never show up through Paperless-ngx's own API", async () => {
    const certs = certsDir();
    respond([
      ["/api/token/", () => Response.json({ token: "paperless-session-token" })],
      ["/flows/instances/?slug=default-provider-authorization-implicit-consent", () => Response.json({ results: [{ pk: 11 }] })],
      ["/flows/instances/?slug=default-provider-invalidation-flow", () => Response.json({ results: [{ pk: 22 }] })],
      ["/crypto/certificatekeypairs/?name=", () => Response.json({ results: [{ pk: "cert-pk" }] })],
      ["/propertymappings/provider/scope/?managed=", () => Response.json({ results: [{ pk: "scope-pk" }] })],
      ["/providers/oauth2/?name=", () => Response.json({ results: [] })],
      ["/providers/oauth2/", () => Response.json({ pk: 33 })],
      ["/core/applications/hexos-paperless/", () => new Response("", { status: 404 })],
      ["/core/applications/", () => Response.json({ slug: "hexos-paperless" })],
      ["/api/profile/social_account_providers/", () => Response.json([])],
    ]);
    const appValues = { paperless: { admin_user: "owner", admin_password: "pw123" } };
    const { ctx: c } = ctx(certs, "http://10.0.0.5:30140", appValues);

    await expect(run(c)).rejects.toThrow(/don't show up yet/);
  });

  test("registers a redirect URI for Paperless-ngx's Anywhere address too, once one is on", async () => {
    const certs = certsDir();
    const calls = authentikAndPaperlessFresh();
    const appValues = { paperless: { admin_user: "owner", admin_password: "pw123" } };
    const { ctx: c } = ctx(certs, "http://10.0.0.5:30140", appValues, ["paperless.k7pqm4tz.relay.hexos.com"]);

    await run(c);

    const providerCall = calls.find((call) => call.method === "POST" && call.url.endsWith("/providers/oauth2/"));
    expect((providerCall?.body as { redirect_uris: Array<{ url: string; matching_mode: string }> }).redirect_uris).toEqual([
      { matching_mode: "strict", url: "http://10.0.0.5:30070/accounts/oidc/authentik/login/callback/" },
      { matching_mode: "strict", url: "https://paperless.k7pqm4tz.relay.hexos.com/accounts/oidc/authentik/login/callback/" },
    ]);
  });

  // Confirmed against a live instance: a provider created through this API, unlike one made through
  // Authentik's own admin UI, signs its ID tokens with HS256 unless a signing_key is set and has no
  // property_mappings attached at all - both of which real OIDC clients reject outright. ML-DSA
  // signing specifically is still disabled (pqcSigningKey is commented out in
  // paperless-ngx/connect_authentik.ts) until Paperless-ngx's own OIDC verifier is confirmed to
  // support it.
  test("reuses a shared RSA signing certificate and the default OpenID scope mappings", async () => {
    const certs = certsDir();
    const calls = authentikAndPaperlessFresh();
    const appValues = { paperless: { admin_user: "owner", admin_password: "pw123" } };
    const { ctx: c } = ctx(certs, "http://10.0.0.5:30140", appValues);

    await run(c);

    expect(calls.some((call) => call.url.includes("/crypto/certificatekeypairs/?name=hexos-oidc-signing"))).toBe(true);
    const providerCall = calls.find((call) => call.method === "POST" && call.url.endsWith("/providers/oauth2/"));
    expect(providerCall?.body).toMatchObject({ signing_key: "cert-pk", property_mappings: ["scope-pk", "scope-pk", "scope-pk"] });
  });

  test("uses Authentik's own Anywhere address as the server_url, not the LAN one, once it has one", async () => {
    const certs = certsDir();
    authentikAndPaperlessFresh();
    const appValues = { paperless: { admin_user: "owner", admin_password: "pw123" } };
    const { ctx: c, updated } = ctx(certs, "http://10.0.0.5:30140", appValues, [], ["authentik-https.hex.example.com"]);

    await run(c);

    const draft = updated() as { paperless: { additional_envs: Array<{ name: string; value: string }> } };
    const providers = JSON.parse(draft.paperless.additional_envs.find((e) => e.name === "PAPERLESS_SOCIALACCOUNT_PROVIDERS")!.value);
    expect(providers.openid_connect.APPS[0].settings.server_url).toBe(
      "https://authentik-https.hex.example.com/application/o/hexos-paperless/.well-known/openid-configuration",
    );
  });
});
