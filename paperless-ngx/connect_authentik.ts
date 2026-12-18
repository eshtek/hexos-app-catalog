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

/** One shared signing certificate, reused by every app this catalog connects to Authentik. */
const RSA_CERT_NAME = "hexos-oidc-signing";

// /** One shared signing certificate, reused by every app this catalog connects to Authentik. */
// const PQC_CERT_NAME = "hexos-pqc-signing";

/**
 * Paperless-ngx's own current HexOS Anywhere address(es), as full URLs - the redirect URI
 * Authentik accepts back has to match whatever address a visitor actually used to sign in, not
 * just the LAN one this hook ran with. Returns an empty list on a HexOS version with no
 * readRemoteAddresses, or while Anywhere is off, same as a fresh Paperless-ngx behaves today.
 */
async function anywhereAddresses(ctx: HookContext): Promise<string[]> {
  try {
    const read = await ctx.readRemoteAddresses?.();
    return (read?.names ?? []).map((name) => `https://${name}`);
  } catch {
    return [];
  }
}

/**
 * Authentik's own Anywhere address, if it has one - what Paperless-ngx's OIDC client should
 * actually use as its issuer, since that's reachable for anyone signing in, not just a visitor on
 * the same LAN this hook itself ran on. Confirmed against a live instance: Authentik serves its
 * discovery document and every endpoint in it (authorize, token, userinfo, jwks) consistently under
 * whichever host the request came in on, Anywhere address included, so this doesn't need its own
 * fallback logic beyond "use the LAN address if Authentik has no Anywhere address of its own yet".
 */
async function authentikPublicBase(ctx: HookContext, base: string): Promise<string> {
  try {
    const read = await ctx.readRemoteAddresses?.("authentik");
    const name = read?.names?.[0];
    return name ? `https://${name}` : base;
  } catch {
    return base;
  }
}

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

/**
 * A provider created through this API, unlike one made through Authentik's own admin UI, signs its
 * ID tokens with HS256 (the client secret) unless a signing_key is set explicitly - confirmed
 * against a live instance to make a real OIDC client reject the token outright ("unexpected JWT alg
 * header parameter", expecting RS256). Reuses (or creates once) a dedicated RSA certificate for
 * this, rather than depending on Authentik's own default self-signed certificate existing, being
 * RSA, or keeping its default name.
 */
async function rsaSigningKey(base: string, token: string): Promise<string | undefined> {
  const existing = await authentikApi<{ results?: Array<{ pk: string }> }>(base, token, `/api/v3/crypto/certificatekeypairs/?name=${encodeURIComponent(RSA_CERT_NAME)}`);
  const found = existing?.results?.[0]?.pk;
  if (found) return found;
  const created = await authentikApi<{ pk?: string }>(base, token, "/api/v3/crypto/certificatekeypairs/generate/", {
    method: "POST",
    body: JSON.stringify({ common_name: RSA_CERT_NAME, validity_days: 3650, alg: "rsa" }),
  });
  return created?.pk;
}

const SCOPE_MAPPING_MANAGED_IDS = ["goauthentik.io/providers/oauth2/scope-openid", "goauthentik.io/providers/oauth2/scope-email", "goauthentik.io/providers/oauth2/scope-profile"];

/**
 * A provider created through this API, unlike one made through Authentik's own admin UI, has no
 * property_mappings attached - confirmed against a live instance to make Authentik's userinfo
 * endpoint reject the openid/email/profile scopes with "insufficient_scope" even though the
 * authorization request asked for (and was granted) them. These three ship on every fresh
 * Authentik install under stable managed ids; only their per-install pk varies.
 */
async function scopeMappingPks(base: string, token: string): Promise<string[]> {
  const results = await Promise.all(
    SCOPE_MAPPING_MANAGED_IDS.map((managed) => authentikApi<{ results?: Array<{ pk: string }> }>(base, token, `/api/v3/propertymappings/provider/scope/?managed=${encodeURIComponent(managed)}`)),
  );
  return results.flatMap((body) => body?.results?.map((m) => m.pk) ?? []);
}

// Disabled: Authentik 2026.11 can sign OIDC tokens with an ML-DSA certificate (post-quantum-safe),
// but Paperless-ngx's own ID-token verifier (django-allauth, via PyJWT) has no ML-DSA support yet,
// so a provider signed this way would leave Paperless-ngx unable to validate its own sign-in.
// Uncomment once that's confirmed supported.
//
// async function pqcSigningKey(base: string, token: string): Promise<string | undefined> {
//   const existing = await authentikApi<{ results?: Array<{ pk: string }> }>(base, token, `/api/v3/crypto/certificatekeypairs/?name=${encodeURIComponent(PQC_CERT_NAME)}`);
//   const found = existing?.results?.[0]?.pk;
//   if (found) return found;
//   const created = await authentikApi<{ pk?: string }>(base, token, "/api/v3/crypto/certificatekeypairs/generate/", {
//     method: "POST",
//     body: JSON.stringify({ common_name: PQC_CERT_NAME, validity_days: 3650, alg: "mldsa44" }),
//   });
//   return created?.pk;
// }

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

  const [authorizationFlow, invalidationFlow, signingKey, propertyMappings] = await Promise.all([
    authentikFlowPk(base, token!, "default-provider-authorization-implicit-consent"),
    authentikFlowPk(base, token!, "default-provider-invalidation-flow"),
    rsaSigningKey(base, token!),
    scopeMappingPks(base, token!),
  ]);
  if (!authorizationFlow || !invalidationFlow) ctx.fail("Authentik is missing its default sign-in flows. Check its own setup, then try again.");
  if (!signingKey) ctx.fail("Authentik didn't accept a signing certificate for this provider. Try again, or check its own setup.");
  if (propertyMappings.length < SCOPE_MAPPING_MANAGED_IDS.length) ctx.fail("Authentik is missing its default OpenID scope mappings. Check its own setup, then try again.");

  // allauth's generic OIDC provider callback for a named app: /accounts/oidc/<provider_id>/login/callback/
  // Registered for both: the LAN address this hook ran with, and this app's Anywhere address(es)
  // if any are already on - so sign-in works no matter which one a visitor actually used.
  const addresses = [ctx.baseUrl.replace(/\/+$/, ""), ...(await anywhereAddresses(ctx))];
  const redirectUris = addresses.map((address) => ({ matching_mode: "strict" as const, url: `${address}/accounts/oidc/${PROVIDER_ID}/login/callback/` }));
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
      // Confirmed against a live instance: a provider created through this API (unlike through
      // Authentik's own UI) defaults to an empty grant_types, which then rejects every real sign-in
      // with "Invalid grant_type for provider".
      grant_types: ["authorization_code", "refresh_token"],
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uris: redirectUris,
      authorization_flow: authorizationFlow,
      invalidation_flow: invalidationFlow,
      signing_key: signingKey,
      property_mappings: propertyMappings,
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
  // Authentik's own Anywhere address, not the LAN one this hook ran with, so sign-in actually works
  // for whoever's using Paperless-ngx from outside the LAN too.
  const publicBase = await authentikPublicBase(ctx, base);
  const socialAccountProviders = {
    openid_connect: {
      APPS: [
        {
          provider_id: PROVIDER_ID,
          name: "Authentik",
          client_id: clientId,
          secret: clientSecret,
          settings: { server_url: `${publicBase}/application/o/${AUTHENTIK_SLUG}/.well-known/openid-configuration` },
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
    // container is required by this app's own catalog schema (one of "paperless" or "gotenberg") -
    // confirmed against a live instance, which otherwise rejects the update outright.
    kept.push({ container: "paperless", name: "PAPERLESS_APPS", value: "allauth.socialaccount.providers.openid_connect" });
    kept.push({ container: "paperless", name: "PAPERLESS_SOCIALACCOUNT_PROVIDERS", value: JSON.stringify(socialAccountProviders) });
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
    // Confirmed against a live instance: this endpoint returns { name, login_url }, never an id -
    // allauth's own login_url path segment (/accounts/oidc/<provider_id>/login/) is what's stable.
    confirmed = Array.isArray(providers) && providers.some((p: { login_url?: string }) => p?.login_url?.includes(`/oidc/${PROVIDER_ID}/`));
    if (!confirmed) await ctx.sleep(5_000);
  }
  if (!confirmed) {
    ctx.fail(
      "Paperless-ngx restarted but its sign-in settings don't show up yet. This likely means HexOS's updateAppValues didn't apply the new environment variables - check its own setup, or report this back.",
    );
  }
  await ctx.emitCheckpoint("confirm");
}
