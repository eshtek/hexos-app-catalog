import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { radarr } from "../profilarr/profilarr_hook";
import type { HookContext } from "./hook_context";

// Profilarr judges each form by its Origin (src/adapter/files/mod.ts, read at 2.3.1): without an
// ORIGIN it takes its address from the request, and with one it takes that address and no other. The
// fake does the same for the sign-in and for each form of a link.

const realFetch = globalThis.fetch;
const PROFILARR = "http://10.0.0.5:30223";
const RADARR = "http://10.0.0.5:30025";
const ANYWHERE = "https://profilarr.k7q2m9xa.local.hexos.com";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "profilarr-origin-"));
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** `expects` is the one address this Profilarr takes forms from. */
function fakes(expects: string, getAppValues?: () => Promise<Record<string, unknown>>) {
  const forms: string[] = [];
  let signedIn = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin === RADARR) return Response.json([]);
    const headers = new Headers(init?.headers);
    if (headers.get("Content-Type") === "application/x-www-form-urlencoded") {
      forms.push(`${url.pathname} from ${headers.get("Origin")}`);
      if (headers.get("Origin") !== expects) {
        return Response.json({ message: "Cross-site POST form submissions are forbidden" }, { status: 403 });
      }
      if (url.pathname === "/auth/login") {
        signedIn = true;
        return Response.json({ type: "redirect", status: 303 }, { headers: { "Set-Cookie": "session=lab; Path=/; Secure" } });
      }
      return Response.json({ type: "success", status: 200 });
    }
    if (url.pathname === "/api/v1/status") {
      if (!signedIn) return new Response(null, { status: 401 });
      return Response.json({
        databases: [{ id: 1, counts: { qualityProfiles: 30 } }],
        arrs: [{ id: 7, sync: { qualityProfiles: { count: 6, status: "idle" } } }],
      });
    }
    if (url.pathname === "/api/v1/databases") return Response.json([{ id: 1, repository_url: "https://github.com/Dictionarry-Hub/database" }]);
    if (url.pathname === "/api/v1/arr") return Response.json([{ id: 7, type: "radarr", url: RADARR }]);
    if (url.pathname === "/databases/1/export") return new Response(null, { status: 404 });
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  const folder = (app: string) => {
    const localPath = join(root, app, "config");
    mkdirSync(localPath, { recursive: true });
    return [{ containerPath: "/config", hostPath: `/mnt/pool/apps/${app}/config`, localPath }];
  };
  writeFileSync(join(folder("radarr")[0].localPath, "config.xml"), "<Config><ApiKey>radarr-key</ApiKey></Config>");
  const ctx = {
    resourceId: "profilarr",
    baseUrl: PROFILARR,
    signIn: { username: "owner", password: "chosen-password" },
    mounts: folder("profilarr"),
    getInstalledAppUrl: async () => RADARR,
    getInstalledAppMounts: async (app: string) => folder(app),
    ...(getAppValues ? { getAppValues } : {}),
    registerCheckpoints: async () => {},
    emitCheckpoint: async () => {},
    skipCheckpoint: async () => {},
    sleep: async () => {},
    fail: (message: string) => {
      throw new Error(message);
    },
  } as unknown as HookContext;
  return { ctx, forms };
}

const withEnvs = (additional_envs: unknown) => async () => ({ profilarr: { additional_envs } });
const withOrigin = (value: string) => withEnvs([{ name: "TZ", value: "UTC" }, { name: "ORIGIN", value }]);
const formsFrom = (origin: string) => ["/auth/login", "/arr/7/sync"].map((path) => `${path} from ${origin}`);

for (const value of [ANYWHERE, `${ANYWHERE}/`]) {
  test(`the link works on a Profilarr whose owner set ORIGIN to ${value}`, async () => {
    const run = fakes(ANYWHERE, withOrigin(value));
    await radarr(run.ctx);
    expect(run.forms).toEqual(formsFrom(ANYWHERE));
  });
}

for (const { label, values } of [
  { label: "no setting of the owner's", values: withEnvs([]) },
  { label: "an empty ORIGIN", values: withOrigin("") },
  { label: "an ORIGIN that is no address", values: withOrigin("profilarr") },
  { label: "a list in ORIGIN, as releases after 2.3.1 take", values: withOrigin(`${ANYWHERE},https://profilarr.example.com`) },
  { label: "settings HexOS couldn't read", values: async () => Promise.reject(new Error("TrueNAS is away")) },
  { label: "a box from before hooks could read settings", values: undefined },
]) {
  test(`the link names the home address with ${label}`, async () => {
    const run = fakes(PROFILARR, values);
    await radarr(run.ctx);
    expect(run.forms).toEqual(formsFrom(PROFILARR));
  });
}
