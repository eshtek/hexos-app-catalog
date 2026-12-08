import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextMount, HookContext } from "./hook_context";

// Giving a file to Nextcloud's user needs root, so the ownership is checked on a real install
import { mock } from "bun:test";
mock.module("node:fs", () => ({ ...require("node:fs"), chownSync: () => {} }));
const { authentik, START_FOLDER, writeStartScript } = await import("../nextcloud/startup");

// Nextcloud's link to Authentik, against the real start-up script with a stand-in for occ.
// Authentik's API is mocked by URL fragment; its bootstrap token is read from a temp "certs" mount,
// the same file Authentik's own post-install hook and dashboard widget use.

const realFetch = globalThis.fetch;
const dirs: string[] = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix)).replace(/\\/g, "/");
  dirs.push(dir);
  return dir;
}

function nextcloud() {
  const base = tempDir("nextcloud-");
  const mount: ContextMount = { hostPath: "/mnt/tank/Applications/nextcloud/startup", containerPath: START_FOLDER, localPath: base };
  writeStartScript(mount);
  return { base, mount, state: `${base}/hexos` };
}

/** Runs the real start-up script as Nextcloud's image would, with a stand-in for occ that logs. */
async function start(base: string, occExit = 0): Promise<string[]> {
  const bin = `${base}/bin`;
  mkdirSync(bin, { recursive: true });
  writeFileSync(`${bin}/php`, `#!/bin/sh\n[ "$1" = "-r" ] && exit 0\nshift\necho "$*" >> "${base}/occ.log"\nexit ${occExit}\n`);
  chmodSync(`${bin}/php`, 0o755);
  writeFileSync(`${bin}/sleep`, "#!/bin/sh\nexit 0\n");
  chmodSync(`${bin}/sleep`, 0o755);
  writeFileSync(`${base}/run.sh`, readFileSync(`${base}/hexos-start.sh`, "utf-8").replaceAll(START_FOLDER, base));
  const run = Bun.spawn(["sh", `${base}/run.sh`, "--work"], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdout: "ignore", stderr: "ignore" });
  await run.exited;
  return occ(base);
}

const occ = (base: string) => (existsSync(`${base}/occ.log`) ? readFileSync(`${base}/occ.log`, "utf-8").trim().split("\n") : []);

function certsMount(withToken = true) {
  const dir = tempDir("authentik-certs-");
  if (withToken) writeFileSync(`${dir}/hexos_widget_token`, "ak_bootstrap_token");
  return { hostPath: "/mnt/tank/Applications/authentik/certs", containerPath: "/certs", localPath: dir };
}

function context(
  mount: ContextMount,
  base: string,
  certs: ContextMount | undefined,
  authentikUrl: string | undefined,
  remoteNames: string[] = [],
  authentikRemoteNames: string[] = [],
) {
  return {
    baseUrl: "http://10.0.0.5:30027",
    mounts: [mount],
    getInstalledAppUrl: async () => authentikUrl,
    getInstalledAppMounts: async () => (certs ? [certs] : []),
    readRemoteAddresses: async (appId?: string) => ({ names: appId === "authentik" ? authentikRemoteNames : remoteNames }),
    registerCheckpoints: async () => {},
    emitCheckpoint: async () => {},
    skipCheckpoint: async () => {},
    sleep: async () => {},
    // Stands in for the restart that makes Nextcloud run its start-up script
    restartApp: async () => void (await start(base)),
    fail: (message: string) => {
      throw new Error(message);
    },
  } as unknown as HookContext;
}

/** A fresh Authentik: no existing provider or application under our slug, flows resolve normally. */
function authentikFresh() {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = decodeURIComponent(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });

    if (url.includes("/flows/instances/") && url.includes("authorization-implicit-consent")) return Response.json({ results: [{ pk: 11 }] });
    if (url.includes("/flows/instances/") && url.includes("invalidation-flow")) return Response.json({ results: [{ pk: 22 }] });
    if (url.includes("/crypto/certificatekeypairs/?name=")) return Response.json({ results: [{ pk: "cert-pk" }] });
    if (url.includes("/propertymappings/provider/scope/?managed=")) return Response.json({ results: [{ pk: "scope-pk" }] });
    if (url.includes("/providers/oauth2/?name=")) return Response.json({ results: [] });
    if (method === "POST" && url.endsWith("/providers/oauth2/")) return Response.json({ pk: 55, ...body });
    if (url.endsWith("/core/applications/hexos-nextcloud/") && method === "GET") return new Response("", { status: 404 });
    if (method === "POST" && url.endsWith("/core/applications/")) return Response.json({ slug: "hexos-nextcloud", ...body });
    if (url.includes("status.php")) return Response.json({ installed: true, maintenance: false });
    return new Response("", { status: 503 });
  }) as typeof fetch;
  return calls;
}

describe("Nextcloud's link to Authentik", () => {
  test("creates a provider and application, then sets occ up with the generated secret", async () => {
    const { base, mount, state } = nextcloud();
    const certs = certsMount();
    const calls = authentikFresh();

    await authentik(context(mount, base, certs, "http://10.0.0.5:30140"));

    const providerCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/providers/oauth2/"));
    expect(providerCall?.body).toMatchObject({
      name: "hexos-nextcloud",
      authorization_flow: 11,
      invalidation_flow: 22,
      grant_types: ["authorization_code", "refresh_token"],
      signing_key: "cert-pk",
      property_mappings: ["scope-pk", "scope-pk", "scope-pk"],
      redirect_uris: [
        { matching_mode: "strict", url: "http://10.0.0.5:30027/index.php/apps/user_oidc/code" },
        { matching_mode: "strict", url: "http://10.0.0.5:30027/apps/user_oidc/code" },
      ],
    });
    const appCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/core/applications/"));
    expect(appCall?.body).toMatchObject({ name: "Nextcloud", slug: "hexos-nextcloud", provider: 55 });

    const log = occ(base);
    expect(log[0]).toBe("app:enable user_oidc");
    expect(log).toContain("config:system:set allow_local_remote_servers --value=true --type=boolean");
    expect(log).toContain("config:system:set overwriteprotocol --value=https");
    const providerLine = log.find((l) => l.startsWith("user_oidc:provider"));
    expect(providerLine).toContain("authentik");
    expect(providerLine).toContain(`--clientid=${(providerCall?.body as { client_id: string }).client_id}`);
    expect(providerLine).toContain("--clientsecret-env=NC_OIDC_CLIENT_SECRET");
    expect(providerLine).toContain("--discoveryuri=http://10.0.0.5:30140/application/o/hexos-nextcloud/.well-known/openid-configuration");

    // The secret reached occ through an env var, not a literal value in the command line or on disk afterward
    expect(providerLine).not.toContain((providerCall?.body as { client_secret: string }).client_secret);
    expect(existsSync(`${state}/authentik.secret`)).toBe(false);
    expect(readFileSync(`${state}/authentik.applied`, "utf-8")).not.toContain((providerCall?.body as { client_secret: string }).client_secret);
  });

  test("updates the existing provider and application instead of creating duplicates", async () => {
    const { base, mount } = nextcloud();
    const certs = certsMount();
    const calls: Array<{ method: string; url: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = decodeURIComponent(String(input instanceof Request ? input.url : input));
      const method = init?.method ?? "GET";
      calls.push({ method, url });
      if (url.includes("/flows/instances/") && url.includes("authorization-implicit-consent")) return Response.json({ results: [{ pk: 11 }] });
      if (url.includes("/flows/instances/") && url.includes("invalidation-flow")) return Response.json({ results: [{ pk: 22 }] });
      if (url.includes("/crypto/certificatekeypairs/?name=")) return Response.json({ results: [{ pk: "cert-pk" }] });
      if (url.includes("/propertymappings/provider/scope/?managed=")) return Response.json({ results: [{ pk: "scope-pk" }] });
      if (url.includes("/providers/oauth2/?name=")) return Response.json({ results: [{ pk: 99 }] });
      if (method === "PATCH" && url.endsWith("/providers/oauth2/99/")) return Response.json({ pk: 99 });
      if (url.endsWith("/core/applications/hexos-nextcloud/") && method === "GET") return Response.json({ slug: "hexos-nextcloud" });
      if (method === "PATCH" && url.endsWith("/core/applications/hexos-nextcloud/")) return Response.json({ slug: "hexos-nextcloud" });
      if (url.includes("status.php")) return Response.json({ installed: true, maintenance: false });
      return new Response("", { status: 503 });
    }) as typeof fetch;

    await authentik(context(mount, base, certs, "http://10.0.0.5:30140"));

    expect(calls.some((c) => c.method === "PATCH" && c.url.endsWith("/providers/oauth2/99/"))).toBe(true);
    expect(calls.some((c) => c.method === "PATCH" && c.url.endsWith("/core/applications/hexos-nextcloud/"))).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/providers/oauth2/"))).toBe(false);
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/core/applications/"))).toBe(false);
  });

  test("fails clearly when Authentik's default flows are missing", async () => {
    const { base, mount } = nextcloud();
    const certs = certsMount();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = decodeURIComponent(String(input));
      if (url.includes("/flows/instances/")) return Response.json({ results: [] });
      return new Response("", { status: 503 });
    }) as typeof fetch;

    await expect(authentik(context(mount, base, certs, "http://10.0.0.5:30140"))).rejects.toThrow(/default sign-in flows/);
  });

  test("fails clearly when Authentik's bootstrap token can't be read", async () => {
    const { base, mount } = nextcloud();
    authentikFresh();

    await expect(authentik(context(mount, base, certsMount(false), "http://10.0.0.5:30140"))).rejects.toThrow(/bootstrap token/);
  });

  test("fails clearly when Authentik isn't installed", async () => {
    const { base, mount } = nextcloud();
    authentikFresh();

    await expect(authentik(context(mount, base, certsMount(), undefined))).rejects.toThrow(/isn't installed/);
  });

  test("registers a redirect URI for Nextcloud's Anywhere address too, once one is on", async () => {
    const { base, mount } = nextcloud();
    const certs = certsMount();
    const calls = authentikFresh();

    await authentik(context(mount, base, certs, "http://10.0.0.5:30140", ["nextcloud.k7pqm4tz.relay.hexos.com"]));

    const providerCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/providers/oauth2/"));
    expect((providerCall?.body as { redirect_uris: Array<{ url: string; matching_mode: string }> }).redirect_uris).toEqual([
      { matching_mode: "strict", url: "http://10.0.0.5:30027/index.php/apps/user_oidc/code" },
      { matching_mode: "strict", url: "http://10.0.0.5:30027/apps/user_oidc/code" },
      { matching_mode: "strict", url: "https://nextcloud.k7pqm4tz.relay.hexos.com/index.php/apps/user_oidc/code" },
      { matching_mode: "strict", url: "https://nextcloud.k7pqm4tz.relay.hexos.com/apps/user_oidc/code" },
    ]);
  });

  // Confirmed against a live instance: a provider created through this API, unlike one made through
  // Authentik's own admin UI, signs its ID tokens with HS256 unless a signing_key is set and has no
  // property_mappings attached at all - both of which real OIDC clients reject outright. ML-DSA
  // signing specifically is still disabled (pqcSigningKey is commented out in nextcloud/startup.ts)
  // until Nextcloud's own OIDC verifier is confirmed to support it.
  test("reuses a shared RSA signing certificate and the default OpenID scope mappings", async () => {
    const { base, mount } = nextcloud();
    const certs = certsMount();
    const calls = authentikFresh();

    await authentik(context(mount, base, certs, "http://10.0.0.5:30140"));

    expect(calls.some((c) => c.url.includes("/crypto/certificatekeypairs/?name=hexos-oidc-signing"))).toBe(true);
    const providerCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/providers/oauth2/"));
    expect(providerCall?.body).toMatchObject({ signing_key: "cert-pk", property_mappings: ["scope-pk", "scope-pk", "scope-pk"] });
  });

  test("uses Authentik's own Anywhere address as the discovery host, not the LAN one, once it has one", async () => {
    const { base, mount } = nextcloud();
    const certs = certsMount();
    authentikFresh();

    await authentik(context(mount, base, certs, "http://10.0.0.5:30140", [], ["authentik-https.hex.example.com"]));

    const providerLine = occ(base).find((l) => l.startsWith("user_oidc:provider"));
    expect(providerLine).toContain(
      `--discoveryuri=https://authentik-https.hex.example.com/application/o/hexos-nextcloud/.well-known/openid-configuration`,
    );
  });
});
