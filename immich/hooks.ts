// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import type { ContextMount, HookContext } from "../_lib/hook_context";

/** The data mount, where this app's own API key is cached for later hook runs to reuse. */
function dataMount(mounts: ContextMount[]): ContextMount | undefined {
  return mounts.find((m) => m.containerPath === "/data") ?? mounts.find((m) => m.hostPath.endsWith("/immich"));
}

const KEY_FILE = "hexos_api_key";

/**
 * Immich has no env-var admin bootstrap (checked against its source): the only non-interactive
 * path is POST /api/auth/admin-sign-up, callable once before any admin exists. This creates that
 * account from the hook's own inputs, logs in, and mints a narrowly-scoped API key this app can
 * reuse for later automation - the same key the connect-authentik hook reads back.
 */
export async function bootstrap(ctx: HookContext): Promise<void> {
  await ctx.registerCheckpoints([
    { id: "ready", message: "Waiting for Immich to finish starting" },
    { id: "admin", message: "Creating the admin account" },
    { id: "key", message: "Creating an API key for automation" },
  ]);

  // /server/ping only confirms the HTTP process answers, not that its database is ready, so the
  // sign-up call below carries its own short retry loop to absorb whatever gap remains.
  await ctx.waitForApp("/api/server/ping", { expectedStatus: 200, maxAttempts: 60, initialDelayMs: 3000, maxDelayMs: 10000 });
  await ctx.emitCheckpoint("ready");

  const dir = dataMount(ctx.mounts);
  if (!dir?.localPath) ctx.fail("HexOS couldn't find Immich's data folder");
  const keyFile = `${dir.localPath}/${KEY_FILE}`;
  if (existsSync(keyFile)) {
    await ctx.skipCheckpoint("admin", "Immich already has an admin account");
    await ctx.skipCheckpoint("key", "Immich already has an automation key");
    return;
  }

  const email = ctx.getInput<string>("admin_email");
  const password = ctx.getInput<string>("admin_password");
  const name = ctx.getInput<string>("admin_name") || "Admin";

  let signedUp = false;
  for (let attempt = 0; attempt < 10 && !signedUp; attempt++) {
    const res = await fetch(`${ctx.baseUrl}/api/auth/admin-sign-up`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, name }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => undefined);
    if (res?.ok) {
      signedUp = true;
    } else if (res?.status === 400) {
      // Admin setup is only ever available once; treat as already done and fall through to login
      signedUp = true;
    } else {
      await ctx.sleep(3_000);
    }
  }
  if (!signedUp) ctx.fail("Immich didn't accept the admin account");

  const login = await fetch(`${ctx.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!login.ok) {
    ctx.fail(
      "Immich didn't accept this login. If it already has an admin account with a different password, create an API key from its own Settings page instead.",
    );
  }
  const { accessToken } = (await login.json()) as { accessToken: string };
  await ctx.emitCheckpoint("admin");

  const keyRes = await fetch(`${ctx.baseUrl}/api/api-keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ name: "HexOS automation", permissions: ["adminConfig.read", "adminConfig.update"] }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!keyRes.ok) ctx.fail("Immich didn't create an API key");
  const { secret } = (await keyRes.json()) as { secret: string };
  writeFileSync(keyFile, secret, { mode: 0o600 });
  await ctx.emitCheckpoint("key");
}

// --- Authentik single sign-on -------------------------------------------------

const AUTHENTIK_SLUG = "hexos-immich";

/** Authentik's non-expiring bootstrap token, the same file its own dashboard widget reads. */
async function authentikToken(ctx: HookContext): Promise<string | undefined> {
  const mounts = await ctx.getInstalledAppMounts("authentik");
  const certs = mounts.find((m) => m.containerPath === "/certs") ?? mounts.find((m) => m.hostPath.endsWith("/authentik/certs"));
  if (!certs?.localPath) return undefined;
  try {
    const token = readFileSync(`${certs.localPath}/hexos_widget_token`, "utf-8").trim();
    return token.length > 0 ? token : undefined;
  } catch {
    return undefined;
  }
}

async function authentikApi<T>(base: string, token: string, path: string, init?: RequestInit): Promise<T | undefined> {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...init?.headers },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
  if (!response?.ok) {
    await response?.body?.cancel();
    return undefined;
  }
  return (await response.json()) as T;
}

/** Every fresh Authentik ships these flows under stable slugs; only their per-install pk varies. */
async function authentikFlowPk(base: string, token: string, slug: string): Promise<string | number | undefined> {
  const body = await authentikApi<{ results?: Array<{ pk: string | number }> }>(base, token, `/api/v3/flows/instances/?slug=${encodeURIComponent(slug)}`);
  return body?.results?.[0]?.pk;
}

/** Immich's own API key, minted by bootstrap() above. */
function immichApiKey(ctx: HookContext): string | undefined {
  const dir = dataMount(ctx.mounts);
  if (!dir?.localPath) return undefined;
  try {
    const key = readFileSync(`${dir.localPath}/${KEY_FILE}`, "utf-8").trim();
    return key.length > 0 ? key : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Creates (or updates) an OAuth2 provider and application in Authentik, the same way as
 * Nextcloud's own connect-authentik hook, then writes Immich's oauth settings directly through
 * its admin API - no restart dance needed, unlike Nextcloud, since Immich's config takes effect
 * live. Generates the client id and secret itself rather than trusting Authentik's create
 * response to echo back a usable one.
 */
export async function connectAuthentik(ctx: HookContext): Promise<void> {
  await ctx.registerCheckpoints([
    { id: "locate", message: "Finding Authentik" },
    { id: "provider", message: "Setting up sign-in in Authentik" },
    { id: "configure", message: "Turning on sign-in in Immich" },
  ]);

  const apiKey = immichApiKey(ctx);
  if (!apiKey) ctx.fail("Immich doesn't have its own automation key yet. Run this app's setup again, then try this once more.");
  const authentikUrl = await ctx.getInstalledAppUrl("authentik");
  if (!authentikUrl) ctx.fail("Authentik isn't installed, or HexOS can't find its port");
  const token = await authentikToken(ctx);
  if (!token) ctx.fail("HexOS couldn't read Authentik's bootstrap token. Reinstall or re-run Authentik's own setup, then try again.");
  const base = authentikUrl!.replace(/\/+$/, "");
  await ctx.emitCheckpoint("locate");

  const [authorizationFlow, invalidationFlow] = await Promise.all([
    authentikFlowPk(base, token!, "default-provider-authorization-implicit-consent"),
    authentikFlowPk(base, token!, "default-provider-invalidation-flow"),
  ]);
  if (!authorizationFlow || !invalidationFlow) ctx.fail("Authentik is missing its default sign-in flows. Check its own setup, then try again.");

  // Immich's own documented redirect URIs: https://docs.immich.app/administration/oauth
  const webRedirect = `${ctx.baseUrl.replace(/\/+$/, "")}/auth/login`;
  const mobileRedirect = "app.immich:///oauth-callback";
  const clientId = `immich-${createHash("sha256").update(ctx.baseUrl).digest("hex").slice(0, 12)}`;
  const clientSecret = randomBytes(32).toString("hex");

  const existingProviders = await authentikApi<{ results?: Array<{ pk: string | number }> }>(
    base,
    token!,
    `/api/v3/providers/oauth2/?name=${encodeURIComponent(AUTHENTIK_SLUG)}`,
  );
  const providerPk = existingProviders?.results?.[0]?.pk;
  const provider = await authentikApi<{ pk: string | number }>(base, token!, providerPk ? `/api/v3/providers/oauth2/${providerPk}/` : "/api/v3/providers/oauth2/", {
    method: providerPk ? "PATCH" : "POST",
    body: JSON.stringify({
      name: AUTHENTIK_SLUG,
      client_type: "confidential",
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uris: [
        { matching_mode: "strict", url: webRedirect },
        { matching_mode: "strict", url: mobileRedirect },
      ],
      authorization_flow: authorizationFlow,
      invalidation_flow: invalidationFlow,
    }),
  });
  if (!provider) ctx.fail("Authentik didn't accept the sign-in provider. Try again, or check its own setup.");

  const applicationExists = await authentikApi(base, token!, `/api/v3/core/applications/${AUTHENTIK_SLUG}/`);
  const application = await authentikApi(base, token!, applicationExists ? `/api/v3/core/applications/${AUTHENTIK_SLUG}/` : "/api/v3/core/applications/", {
    method: applicationExists ? "PATCH" : "POST",
    body: JSON.stringify({ name: "Immich", slug: AUTHENTIK_SLUG, provider: provider.pk }),
  });
  if (!application) ctx.fail("Authentik didn't accept the application. Try again, or check its own setup.");
  await ctx.emitCheckpoint("provider");

  // Immich's own documented example configures the bare issuer, not the discovery document itself
  const issuerUrl = `${base}/application/o/${AUTHENTIK_SLUG}/`;

  const config = await fetch(`${ctx.baseUrl}/api/admin/config`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!config.ok) ctx.fail("Immich didn't return its current configuration");
  const current = (await config.json()) as Record<string, unknown>;
  const oauth = (current.oauth ?? {}) as Record<string, unknown>;

  const write = await fetch(`${ctx.baseUrl}/api/admin/config`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      ...current,
      oauth: { ...oauth, enabled: true, issuerUrl, clientId, clientSecret },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!write.ok) ctx.fail("Immich didn't accept its sign-in settings");
  await ctx.emitCheckpoint("configure");
}
