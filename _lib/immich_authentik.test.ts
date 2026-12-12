import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextMount, HookContext } from "./hook_context";
import { bootstrap, connectAuthentik } from "../immich/hooks";

// Immich's admin-bootstrap hook (POST /api/auth/admin-sign-up, no env-var path exists) and its
// Connect to Authentik action, both mocked at the fetch layer - Immich's own config takes effect
// live through its API, with no restart or shell dance needed, unlike Nextcloud.

const realFetch = globalThis.fetch;
const dirs: string[] = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dataDir() {
  const dir = mkdtempSync(join(tmpdir(), "immich-data-")).replace(/\\/g, "/");
  dirs.push(dir);
  return dir;
}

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

function bootstrapCtx(data: string, overrides: Partial<Record<"admin_email" | "admin_name" | "admin_password", string>> = {}) {
  const mount: ContextMount = { hostPath: "/mnt/tank/Applications/photos/immich", containerPath: "/data", localPath: data };
  const inputs: Record<string, string> = { admin_email: "owner@example.com", admin_password: "s3cret-pass", admin_name: "Admin", ...overrides };
  return {
    baseUrl: "http://10.0.0.5:2283",
    mounts: [mount],
    getInput: <T>(id: string) => inputs[id] as T,
    registerCheckpoints: async () => {},
    emitCheckpoint: async () => {},
    skipCheckpoint: async () => {},
    sleep: async () => {},
    waitForApp: async () => new Response(null, { status: 200 }),
    fail: (message: string) => {
      throw new Error(message);
    },
  } as unknown as HookContext;
}

describe("Immich's admin bootstrap", () => {
  test("signs up, logs in, and stores the API key secret", async () => {
    const data = dataDir();
    const calls = respond([
      ["/api/auth/admin-sign-up", () => Response.json({ id: "u1" })],
      ["/api/auth/login", () => Response.json({ accessToken: "session-token" })],
      ["/api/api-keys", () => Response.json({ secret: "immich-secret-123" })],
    ]);

    await bootstrap(bootstrapCtx(data));

    const keyFile = `${data}/hexos_api_key`;
    expect(existsSync(keyFile)).toBe(true);
    expect(readFileSync(keyFile, "utf-8")).toBe("immich-secret-123");

    const signUp = calls.find((c) => c.url.includes("admin-sign-up"));
    expect(signUp?.body).toMatchObject({ email: "owner@example.com", password: "s3cret-pass", name: "Admin" });
    const keyCall = calls.find((c) => c.url.includes("/api/api-keys"));
    expect(keyCall?.body).toMatchObject({ permissions: ["adminConfig.read", "adminConfig.update"] });
  });

  test("treats an already-existing admin (400) as fine, and still logs in for a key", async () => {
    const data = dataDir();
    respond([
      ["/api/auth/admin-sign-up", () => new Response("", { status: 400 })],
      ["/api/auth/login", () => Response.json({ accessToken: "session-token" })],
      ["/api/api-keys", () => Response.json({ secret: "immich-secret-123" })],
    ]);

    await bootstrap(bootstrapCtx(data));
    expect(existsSync(`${data}/hexos_api_key`)).toBe(true);
  });

  test("fails clearly when login doesn't accept the password", async () => {
    const data = dataDir();
    respond([
      ["/api/auth/admin-sign-up", () => new Response("", { status: 400 })],
      ["/api/auth/login", () => new Response("", { status: 401 })],
    ]);

    await expect(bootstrap(bootstrapCtx(data))).rejects.toThrow(/didn't accept this login/);
  });

  test("does nothing when already bootstrapped", async () => {
    const data = dataDir();
    writeFileSync(`${data}/hexos_api_key`, "existing-secret");
    const calls = respond([]);

    await bootstrap(bootstrapCtx(data));
    expect(calls.length).toBe(0);
    expect(readFileSync(`${data}/hexos_api_key`, "utf-8")).toBe("existing-secret");
  });
});

function connectCtx(
  data: string,
  certs: string | undefined,
  authentikUrl: string | undefined,
  remoteNames: string[] = [],
  authentikRemoteNames: string[] = [],
) {
  const mount: ContextMount = { hostPath: "/mnt/tank/Applications/photos/immich", containerPath: "/data", localPath: data };
  const certsMount: ContextMount | undefined = certs
    ? { hostPath: "/mnt/tank/Applications/authentik/certs", containerPath: "/certs", localPath: certs }
    : undefined;
  return {
    baseUrl: "http://10.0.0.5:2283",
    mounts: [mount],
    getInstalledAppUrl: async () => authentikUrl,
    getInstalledAppMounts: async () => (certsMount ? [certsMount] : []),
    readRemoteAddresses: async (appId?: string) => ({ names: appId === "authentik" ? authentikRemoteNames : remoteNames }),
    registerCheckpoints: async () => {},
    emitCheckpoint: async () => {},
    skipCheckpoint: async () => {},
    fail: (message: string) => {
      throw new Error(message);
    },
  } as unknown as HookContext;
}

/** Every default scope mapping this hook looks up, matched by their stable managed id. */
function scopeMappingAnswer(): [string, () => Response] {
  return ["/propertymappings/provider/scope/?managed=", () => Response.json({ results: [{ pk: "scope-pk" }] })];
}

function authentikAndImmichFresh() {
  return respond([
    ["/flows/instances/?slug=default-provider-authorization-implicit-consent", () => Response.json({ results: [{ pk: 11 }] })],
    ["/flows/instances/?slug=default-provider-invalidation-flow", () => Response.json({ results: [{ pk: 22 }] })],
    ["/crypto/certificatekeypairs/?name=", () => Response.json({ results: [{ pk: "cert-pk" }] })],
    scopeMappingAnswer(),
    ["/providers/oauth2/?name=", () => Response.json({ results: [] })],
    ["/providers/oauth2/", () => Response.json({ pk: 77 })],
    ["/core/applications/hexos-immich/", () => new Response("", { status: 404 })],
    ["/core/applications/", () => Response.json({ slug: "hexos-immich" })],
    ["/api/admin/config", () => Response.json({ oauth: { enabled: false }, otherSection: { keep: "me" } })],
  ]);
}

describe("Immich's link to Authentik", () => {
  test("creates a provider and application, then turns sign-in on without losing other config", async () => {
    const data = dataDir();
    writeFileSync(`${data}/hexos_api_key`, "immich-admin-key");
    const certs = certsDir();
    const calls = authentikAndImmichFresh();

    await connectAuthentik(connectCtx(data, certs, "http://10.0.0.5:30140"));

    const providerCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/providers/oauth2/"));
    expect(providerCall?.body).toMatchObject({
      name: "hexos-immich",
      authorization_flow: 11,
      invalidation_flow: 22,
      grant_types: ["authorization_code", "refresh_token"],
      signing_key: "cert-pk",
      property_mappings: ["scope-pk", "scope-pk", "scope-pk"],
      redirect_uris: [
        { matching_mode: "strict", url: "http://10.0.0.5:2283/auth/login" },
        { matching_mode: "strict", url: "app.immich:///oauth-callback" },
      ],
    });
    const appCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/core/applications/"));
    expect(appCall?.body).toMatchObject({ name: "Immich", slug: "hexos-immich", provider: 77 });

    const configWrite = calls.find((c) => c.method === "PUT" && c.url.endsWith("/api/admin/config"));
    expect(configWrite?.body).toMatchObject({
      otherSection: { keep: "me" },
      oauth: { enabled: true, issuerUrl: "http://10.0.0.5:30140/application/o/hexos-immich/" },
    });
    expect((configWrite?.body as { oauth: { clientId: string } }).oauth.clientId).toMatch(/^immich-/);
  });

  test("updates the existing provider and application instead of creating duplicates", async () => {
    const data = dataDir();
    writeFileSync(`${data}/hexos_api_key`, "immich-admin-key");
    const certs = certsDir();
    const calls = respond([
      ["/flows/instances/?slug=default-provider-authorization-implicit-consent", () => Response.json({ results: [{ pk: 11 }] })],
      ["/flows/instances/?slug=default-provider-invalidation-flow", () => Response.json({ results: [{ pk: 22 }] })],
      ["/crypto/certificatekeypairs/?name=", () => Response.json({ results: [{ pk: "cert-pk" }] })],
      scopeMappingAnswer(),
      ["/providers/oauth2/?name=", () => Response.json({ results: [{ pk: 99 }] })],
      ["/providers/oauth2/99/", () => Response.json({ pk: 99 })],
      ["/core/applications/hexos-immich/", () => Response.json({ slug: "hexos-immich" })],
      ["/api/admin/config", () => Response.json({ oauth: {} })],
    ]);

    await connectAuthentik(connectCtx(data, certs, "http://10.0.0.5:30140"));

    expect(calls.some((c) => c.method === "PATCH" && c.url.endsWith("/providers/oauth2/99/"))).toBe(true);
    expect(calls.some((c) => c.method === "PATCH" && c.url.endsWith("/core/applications/hexos-immich/"))).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/providers/oauth2/"))).toBe(false);
  });

  test("fails clearly when Immich hasn't been bootstrapped with its own API key yet", async () => {
    const data = dataDir();
    const certs = certsDir();
    authentikAndImmichFresh();

    await expect(connectAuthentik(connectCtx(data, certs, "http://10.0.0.5:30140"))).rejects.toThrow(/automation key/);
  });

  test("fails clearly when Authentik's bootstrap token can't be read", async () => {
    const data = dataDir();
    writeFileSync(`${data}/hexos_api_key`, "immich-admin-key");
    authentikAndImmichFresh();

    await expect(connectAuthentik(connectCtx(data, certsDir(false), "http://10.0.0.5:30140"))).rejects.toThrow(/bootstrap token/);
  });

  test("registers a web redirect for Immich's Anywhere address too, once one is on", async () => {
    const data = dataDir();
    writeFileSync(`${data}/hexos_api_key`, "immich-admin-key");
    const certs = certsDir();
    const calls = authentikAndImmichFresh();

    await connectAuthentik(connectCtx(data, certs, "http://10.0.0.5:30140", ["immich.k7pqm4tz.relay.hexos.com"]));

    const providerCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/providers/oauth2/"));
    expect((providerCall?.body as { redirect_uris: Array<{ url: string; matching_mode: string }> }).redirect_uris).toEqual([
      { matching_mode: "strict", url: "http://10.0.0.5:2283/auth/login" },
      { matching_mode: "strict", url: "https://immich.k7pqm4tz.relay.hexos.com/auth/login" },
      { matching_mode: "strict", url: "app.immich:///oauth-callback" },
    ]);
  });

  // Confirmed against a live instance: a provider created through this API, unlike one made through
  // Authentik's own admin UI, signs its ID tokens with HS256 unless a signing_key is set and has no
  // property_mappings attached at all - both of which real OIDC clients reject outright. ML-DSA
  // signing specifically is still disabled (pqcSigningKey is commented out in immich/hooks.ts)
  // until it's confirmed Immich's own OIDC verifier can validate an ML-DSA-signed token.
  test("reuses a shared RSA signing certificate and the default OpenID scope mappings", async () => {
    const data = dataDir();
    writeFileSync(`${data}/hexos_api_key`, "immich-admin-key");
    const certs = certsDir();
    const calls = authentikAndImmichFresh();

    await connectAuthentik(connectCtx(data, certs, "http://10.0.0.5:30140"));

    expect(calls.some((c) => c.url.includes("/crypto/certificatekeypairs/?name=hexos-oidc-signing"))).toBe(true);
    expect(calls.some((c) => c.url.includes("/crypto/certificatekeypairs/generate/"))).toBe(false);
    const providerCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/providers/oauth2/"));
    expect(providerCall?.body).toMatchObject({ signing_key: "cert-pk", property_mappings: ["scope-pk", "scope-pk", "scope-pk"] });
  });

  test("generates a signing certificate once, when none exists yet", async () => {
    const data = dataDir();
    writeFileSync(`${data}/hexos_api_key`, "immich-admin-key");
    const certs = certsDir();
    const calls = respond([
      ["/flows/instances/?slug=default-provider-authorization-implicit-consent", () => Response.json({ results: [{ pk: 11 }] })],
      ["/flows/instances/?slug=default-provider-invalidation-flow", () => Response.json({ results: [{ pk: 22 }] })],
      ["/crypto/certificatekeypairs/?name=", () => Response.json({ results: [] })],
      ["/crypto/certificatekeypairs/generate/", () => Response.json({ pk: "new-cert-pk" })],
      scopeMappingAnswer(),
      ["/providers/oauth2/?name=", () => Response.json({ results: [] })],
      ["/providers/oauth2/", () => Response.json({ pk: 77 })],
      ["/core/applications/hexos-immich/", () => new Response("", { status: 404 })],
      ["/core/applications/", () => Response.json({ slug: "hexos-immich" })],
      ["/api/admin/config", () => Response.json({ oauth: {} })],
    ]);

    await connectAuthentik(connectCtx(data, certs, "http://10.0.0.5:30140"));

    const generateCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/crypto/certificatekeypairs/generate/"));
    expect(generateCall?.body).toMatchObject({ common_name: "hexos-oidc-signing", alg: "rsa" });
    const providerCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/providers/oauth2/"));
    expect(providerCall?.body).toMatchObject({ signing_key: "new-cert-pk" });
  });

  test("uses Authentik's own Anywhere address as the issuer, not the LAN one, once it has one", async () => {
    const data = dataDir();
    writeFileSync(`${data}/hexos_api_key`, "immich-admin-key");
    const certs = certsDir();
    const calls = authentikAndImmichFresh();

    await connectAuthentik(connectCtx(data, certs, "http://10.0.0.5:30140", [], ["authentik-https.hex.example.com"]));

    const configWrite = calls.find((c) => c.method === "PUT" && c.url.endsWith("/api/admin/config"));
    expect((configWrite?.body as { oauth: { issuerUrl: string } }).oauth.issuerUrl).toBe("https://authentik-https.hex.example.com/application/o/hexos-immich/");
  });
});
