// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

import type { HookContext } from "../_lib/hook_context";

/**
 * Paperless-ngx's OIDC login (PAPERLESS_SOCIALACCOUNT_PROVIDERS, PAPERLESS_APPS) is read once at
 * process start, with no live API or config file to change it instead - checked against its own
 * docs, which say plainly that on Docker "paperless.conf is not used" and these are set only
 * through the container's own environment. So unlike Nextcloud (occ-via-restart) or Immich (a
 * live settings API), the only way to apply this is new env vars at container re-creation.
 *
 * This hook calls ctx.updateAppValues() for that - a method named in the mirrored hook_context.ts
 * with no documented contract found anywhere in the authoritative docs, so its real behavior here
 * is genuinely unverified until tested against a live HexOS instance. If it doesn't exist, isn't
 * a function, or doesn't actually trigger a re-create, this hook fails cleanly rather than
 * reporting success it can't back up - see the verification step at the end, which checks
 * Paperless's own API for the new provider rather than just trusting the write succeeded.
 */

const AUTHENTIK_SLUG = "hexos-paperless";
const PROVIDER_ID = "authentik";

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

async function authentikFlowPk(base: string, token: string, slug: string): Promise<string | number | undefined> {
  const body = await authentikApi<{ results?: Array<{ pk: string | number }> }>(base, token, `/api/v3/flows/instances/?slug=${encodeURIComponent(slug)}`);
  return body?.results?.[0]?.pk;
}

/** Paperless's own documented admin credentials, read back from its already-resolved app_values. */
async function paperlessAdmin(ctx: HookContext): Promise<{ user: string; password: string } | undefined> {
  if (!ctx.getAppValues) return undefined;
  try {
    const values = await ctx.getAppValues();
    const paperless = (values?.paperless ?? {}) as { admin_user?: string; admin_password?: string };
    return paperless.admin_user && paperless.admin_password ? { user: paperless.admin_user, password: paperless.admin_password } : undefined;
  } catch {
    return undefined;
  }
}

async function paperlessToken(ctx: HookContext, user: string, password: string): Promise<string | undefined> {
  const res = await fetch(`${ctx.baseUrl}/api/token/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: user, password }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => undefined);
  if (!res?.ok) return undefined;
  const body = (await res.json()) as { token?: string };
  return body.token;
}

export async function run(ctx: HookContext): Promise<void> {
  await ctx.registerCheckpoints([
    { id: "locate", message: "Finding Authentik" },
    { id: "provider", message: "Setting up sign-in in Authentik" },
    { id: "apply", message: "Turning on sign-in in Paperless-ngx" },
    { id: "confirm", message: "Checking Paperless-ngx picked it up" },
  ]);

  const admin = await paperlessAdmin(ctx);
  if (!admin) ctx.fail("HexOS couldn't read Paperless-ngx's own admin account. Check its setup, then try again.");
  const paperlessApiToken = await paperlessToken(ctx, admin!.user, admin!.password);
  if (!paperlessApiToken) ctx.fail("Paperless-ngx didn't accept its own admin credentials. Check its setup, then try again.");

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

  // allauth's generic OIDC provider callback for a named app: /accounts/oidc/<provider_id>/login/callback/
  const redirectUri = `${ctx.baseUrl.replace(/\/+$/, "")}/accounts/oidc/${PROVIDER_ID}/login/callback/`;
  const clientId = `paperless-${createHash("sha256").update(ctx.baseUrl).digest("hex").slice(0, 12)}`;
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
      redirect_uris: [{ matching_mode: "strict", url: redirectUri }],
      authorization_flow: authorizationFlow,
      invalidation_flow: invalidationFlow,
    }),
  });
  if (!provider) ctx.fail("Authentik didn't accept the sign-in provider. Try again, or check its own setup.");

  const applicationExists = await authentikApi(base, token!, `/api/v3/core/applications/${AUTHENTIK_SLUG}/`);
  const application = await authentikApi(base, token!, applicationExists ? `/api/v3/core/applications/${AUTHENTIK_SLUG}/` : "/api/v3/core/applications/", {
    method: applicationExists ? "PATCH" : "POST",
    body: JSON.stringify({ name: "Paperless-ngx", slug: AUTHENTIK_SLUG, provider: provider.pk }),
  });
  if (!application) ctx.fail("Authentik didn't accept the application. Try again, or check its own setup.");
  await ctx.emitCheckpoint("provider");

  // django-allauth's generic OpenID Connect provider: one named app per identity provider, keyed
  // by provider_id. Best-effort shape from allauth's own convention - not independently confirmed
  // against Paperless-ngx's exact fork of it.
  const socialAccountProviders = {
    openid_connect: {
      APPS: [
        {
          provider_id: PROVIDER_ID,
          name: "Authentik",
          client_id: clientId,
          secret: clientSecret,
          settings: { server_url: `${base}/application/o/${AUTHENTIK_SLUG}/.well-known/openid-configuration` },
        },
      ],
    },
  };

  if (!ctx.updateAppValues) {
    ctx.fail("This server's HexOS needs an update before it can change Paperless-ngx's settings. Try again after it updates.");
  }
  // updateAppValues hands the callback a mutable copy and restarts the app itself when anything
  // actually changed - no separate restartApp() call needed, and a false return just means it
  // was already set correctly, not a failure.
  await ctx.updateAppValues!((values) => {
    const paperless = (values.paperless ??= {}) as { additional_envs?: Array<{ container?: string; name?: string; value?: string }> };
    const kept = (paperless.additional_envs ?? []).filter((e) => e?.name !== "PAPERLESS_APPS" && e?.name !== "PAPERLESS_SOCIALACCOUNT_PROVIDERS");
    kept.push({ name: "PAPERLESS_APPS", value: "allauth.socialaccount.providers.openid_connect" });
    kept.push({ name: "PAPERLESS_SOCIALACCOUNT_PROVIDERS", value: JSON.stringify(socialAccountProviders) });
    paperless.additional_envs = kept;
  });
  await ctx.emitCheckpoint("apply");

  // Verified, not just trusted: poll Paperless's own API for the provider this just configured,
  // since updateAppValues's real effect on a live instance hasn't been confirmed any other way.
  let confirmed = false;
  for (let attempt = 0; attempt < 30 && !confirmed; attempt++) {
    const providers = await fetch(`${ctx.baseUrl}/api/profile/social_account_providers/`, {
      headers: { Authorization: `Token ${paperlessApiToken}` },
      signal: AbortSignal.timeout(10_000),
    })
      .then((r) => (r.ok ? r.json() : undefined))
      .catch(() => undefined);
    confirmed = Array.isArray(providers) && providers.some((p: { id?: string }) => p?.id?.includes(PROVIDER_ID) || p?.id === "openid_connect");
    if (!confirmed) await ctx.sleep(5_000);
  }
  if (!confirmed) {
    ctx.fail(
      "Paperless-ngx restarted but its sign-in settings don't show up yet. This likely means HexOS's updateAppValues didn't apply the new environment variables - check its own setup, or report this back.",
    );
  }
  await ctx.emitCheckpoint("confirm");
}
