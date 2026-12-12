// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import type { ContextMount, HookContext } from "../_lib/hook_context";

/**
 * Nextcloud's apps and their settings can only be changed from inside it, with its occ command, and
 * HexOS has no way to run a command in an app. Nextcloud's image runs every executable *.sh in
 * /docker-entrypoint-hooks.d/before-starting at each start, as www-data, so HexOS mounts a folder of
 * its own there and keeps one script in it. A link writes what it wants into hexos/<name>.wanted and
 * restarts Nextcloud. The script applies it and records that it did.
 *
 * The image stops the container when one of these scripts fails, and TrueNAS gives up on a start
 * that isn't healthy in about 90 seconds. So the script always exits 0, does its work in the
 * background, and time-limits every occ call. What it couldn't do is tried again at the next start. A wanted file is
 * applied once and kept beside it as <name>.applied, which also tells a link it took: occ's own
 * checks passed, as richdocuments:activate-config's reach Collabora and back. A setting the owner
 * changes later stays changed until a link asks for something new. With no wanted files the script does nothing, so a Nextcloud
 * with no links starts exactly as it did.
 */

const WWW_DATA = 33;
const SCRIPT = "hexos-start.sh";
const STATE_DIR = "hexos";
/** Where Nextcloud's image looks for the scripts, and where HexOS mounts its folder. */
export const START_FOLDER = "/docker-entrypoint-hooks.d/before-starting";

export const START_SCRIPT = `#!/bin/sh
# Written by HexOS. Runs at each Nextcloud start. It must never stop Nextcloud from starting.
dir=${START_FOLDER}/${STATE_DIR}
[ -d "$dir" ] || exit 0

# TrueNAS gives the container about 90 seconds to turn healthy, and the app store can take longer,
# so the work runs beside the start and this script returns at once.
if [ "$1" != "--work" ]; then
  setsid nohup /bin/sh "$0" --work >/dev/null 2>&1 &
  exit 0
fi

occ_try() { timeout 180 php /var/www/html/occ "$@"; }
value_of() { sed -n "s/^$2=//p" "$1" | head -n 1; }
app_on() { occ_try app:enable "$1"; }

apply_collabora() {
  url=$(value_of "$1" url)
  [ -n "$url" ] || return 1
  # Over https Collabora serves the server's self-signed certificate
  verify=no
  case "$url" in https:*) verify=yes ;; esac
  app_on richdocuments &&
    occ_try config:app:set richdocuments disable_certificate_verification --value="$verify" &&
    occ_try config:app:set richdocuments wopi_url --value="$url" &&
    occ_try config:app:set richdocuments public_wopi_url --value="$url" &&
    occ_try richdocuments:activate-config
}

# Euro-Office's and ONLYOFFICE's apps are the same with another name. The office's secret waits
# beside the wanted file only until it's applied, and its certificate is the server's own. The
# chart's overwrite.cli.url is http://localhost, so the office is told Nextcloud's own address.
apply_office() {
  url=$(value_of "$1" url)
  storage=$(value_of "$1" storage)
  secret_file="\${1%.wanted}.secret"
  [ -n "$url" ] && [ -n "$storage" ] && [ -s "$secret_file" ] || return 1
  app_on "$2" &&
    occ_try config:app:set "$2" verify_peer_off --value=true &&
    occ_try config:app:set "$2" DocumentServerUrl --value="$url/" &&
    occ_try config:app:set "$2" StorageUrl --value="$storage/" &&
    occ_try config:app:set "$2" jwt_secret --value="$(cat "$secret_file")" &&
    check_office "$2" &&
    rm -f "$secret_file"
}

# occ's check has the office fetch a file from Nextcloud, whose web server starts beside this script.
# So the check waits for it, and gives the office a few tries.
nextcloud_up() { php -r 'exit(@file_get_contents("http://localhost/status.php") === false ? 1 : 0);'; }
check_office() {
  tries=0
  until nextcloud_up; do
    tries=$((tries + 1))
    [ $tries -ge 60 ] && break
    sleep 5
  done
  tries=0
  until occ_try "$1:documentserver" --check; do
    tries=$((tries + 1))
    [ $tries -ge 6 ] && return 1
    sleep 20
  done
}

apply_drawio() {
  url=$(value_of "$1" url)
  [ -n "$url" ] || return 1
  app_on drawio && occ_try config:app:set drawio DrawioUrl --value="$url"
}

apply_paperless() {
  url=$(value_of "$1" url)
  [ -n "$url" ] || return 1
  app_on integration_paperless && occ_try config:app:set integration_paperless default_url --value="$url"
}

apply_ollama() {
  url=$(value_of "$1" url)
  [ -n "$url" ] || return 1
  app_on integration_openai && app_on assistant &&
    occ_try config:app:set integration_openai url --value="$url"
}

# Authentik's secret waits beside the wanted file only until it's applied, same as an office's.
# --clientsecret-env keeps it out of this script's own argument list. allow_local_remote_servers
# and overwriteprotocol go first: without them, Nextcloud can refuse to even reach Authentik's
# discovery URL when it's on a local address, and generates the wrong redirect URI behind HexOS's
# own Anywhere proxy.
apply_authentik() {
  clientid=$(value_of "$1" clientid)
  discoveryuri=$(value_of "$1" discoveryuri)
  secret_file="\${1%.wanted}.secret"
  [ -n "$clientid" ] && [ -n "$discoveryuri" ] && [ -s "$secret_file" ] || return 1
  app_on user_oidc &&
    occ_try config:system:set allow_local_remote_servers --value=true --type=boolean &&
    occ_try config:system:set overwriteprotocol --value=https || return 1
  export NC_OIDC_CLIENT_SECRET="$(cat "$secret_file")"
  occ_try user_oidc:provider authentik --clientid="$clientid" --clientsecret-env=NC_OIDC_CLIENT_SECRET --discoveryuri="$discoveryuri"
  status=$?
  unset NC_OIDC_CLIENT_SECRET
  [ "$status" -eq 0 ] && rm -f "$secret_file"
  return "$status"
}

# One of Nextcloud's list settings, a value a line, and nothing when it isn't set.
list_of() { occ_try config:system:get "$1" 2>/dev/null; }

# Writes a list setting over the one there, index by index, so it is never empty on the way.
write_list() {
  key=$1
  old=$(list_of "$key" | grep -c .)
  shift
  i=0
  for value in "$@"; do
    occ_try config:system:set "$key" "$i" --value="$value" >/dev/null || return 1
    i=$((i + 1))
  done
  while [ "$i" -lt "$old" ]; do
    occ_try config:system:delete "$key" "$i" >/dev/null || return 1
    i=$((i + 1))
  done
}

# Where a request from the server itself arrives from: this container's default gateway.
gateway_of() {
  php -r 'foreach (file("/proc/net/route") as $l) { $f = preg_split("/\\s+/", trim($l)); if (($f[1] ?? "") === "00000000") { echo long2ip(unpack("V", hex2bin($f[2]))[1]); break; } }'
}

# The image's other start-up scripts are done once the web server answers. TrueNAS's own rewrites
# the trusted domains from the list it read at the start, which would drop a name added meanwhile.
wait_started() {
  tries=0
  until curl -fsS -m 3 -o /dev/null -H "Host: localhost" http://localhost/status.php 2>/dev/null; do
    tries=$((tries + 1))
    [ "$tries" -lt 300 ] || return 1
    sleep 2
  done
}

# Nextcloud answers only at the addresses it trusts, and believes only a proxy it trusts about the
# address and scheme a visitor used. names= holds the app's Anywhere names. The names and the proxy
# added last time are taken out first, so a name that is gone stops being trusted.
apply_anywhere() (
  set -f
  wait_started || exit 1
  names=$(value_of "$1" names)
  before=$(value_of "$dir/anywhere.applied" names 2>/dev/null)
  domains=$(list_of trusted_domains)
  [ -n "$domains" ] || exit 1
  set --
  for domain in $domains; do
    case " $before " in *" $domain "*) ;; *) set -- "$@" "$domain" ;; esac
  done
  for name in $names; do
    case " $* " in *" $name "*) ;; *) set -- "$@" "$name" ;; esac
  done
  write_list trusted_domains "$@" || exit 1

  gateway=$(gateway_of)
  added=$(cat "$dir/anywhere.proxy" 2>/dev/null)
  set --
  for proxy in $(list_of trusted_proxies); do
    [ "$proxy" = "$added" ] || set -- "$@" "$proxy"
  done
  rm -f "$dir/anywhere.proxy"
  if [ -n "$names" ] && [ -n "$gateway" ]; then
    case " $* " in
      *" $gateway "*) ;;
      *)
        set -- "$@" "$gateway"
        printf '%s\\n' "$gateway" >"$dir/anywhere.proxy"
        ;;
    esac
  fi
  write_list trusted_proxies "$@" || exit 1
  # Applied only once Nextcloud holds every name
  for name in $names; do
    list_of trusted_domains | grep -qxF "$name" || exit 1
  done
)

{
  for file in "$dir"/*.wanted; do
    [ -f "$file" ] || continue
    name=$(basename "$file" .wanted)
    cmp -s "$file" "$dir/$name.applied" && continue
    echo "$(date -u +%FT%TZ) applying $name"
    case "$name" in
      collabora) apply_collabora "$file" ;;
      eurooffice | onlyoffice) apply_office "$file" "$name" ;;
      drawio) apply_drawio "$file" ;;
      paperless) apply_paperless "$file" ;;
      ollama) apply_ollama "$file" ;;
      authentik) apply_authentik "$file" ;;
      anywhere) apply_anywhere "$file" ;;
      *) false ;;
    esac
    if [ $? -eq 0 ]; then
      cp "$file" "$dir/$name.applied"
      echo "$(date -u +%FT%TZ) applied $name"
    else
      echo "$(date -u +%FT%TZ) failed $name"
    fi
  done
  tail -n 200 "$dir/start.log" >"$dir/start.log.next" 2>/dev/null && mv "$dir/start.log.next" "$dir/start.log"
} >>"$dir/start.log" 2>&1
exit 0
`;

export function startMount(mounts: ContextMount[]): ContextMount | undefined {
  return mounts.find((m) => m.containerPath === START_FOLDER);
}

function own(path: string) {
  chownSync(path, WWW_DATA, WWW_DATA);
}

/**
 * Put the script in place: a new one under another name and renamed, so a start never reads half.
 * The image runs these scripts as www-data, and a folder it can't enter stops the container, so the
 * script's `start_mount` has HexOS give the folder to www-data before Nextcloud starts on it.
 */
export function writeStartScript(mount: ContextMount) {
  const state = `${mount.localPath}/${STATE_DIR}`;
  if (!existsSync(state)) mkdirSync(state, { recursive: true, mode: 0o750 });
  own(state);
  const path = `${mount.localPath}/${SCRIPT}`;
  let current: string | undefined;
  try {
    current = readFileSync(path, "utf-8");
  } catch {}
  if (current === START_SCRIPT) return;
  writeFileSync(`${path}.next`, START_SCRIPT, { mode: 0o755 });
  own(`${path}.next`);
  chmodSync(`${path}.next`, 0o755);
  renameSync(`${path}.next`, path);
}

/** Before the first start: the script goes in with an empty list of what's wanted. */
export async function seed(ctx: HookContext) {
  await ctx.registerCheckpoints([{ id: "script", message: "Preparing Nextcloud's start-up folder" }]);
  const mount = startMount(ctx.mounts);
  if (!mount) {
    await ctx.skipCheckpoint("script", "This Nextcloud has no start-up folder");
    return;
  }
  writeStartScript(mount);
  await ctx.emitCheckpoint("script");
}

// --- once it's up ------------------------------------------------------------

/**
 * Waits out Nextcloud's first start, which installs its database and takes minutes, so what comes
 * next in a run finds it ready. For a Nextcloud that predates its start-up folder, or lost its
 * script, this also puts the script back.
 */
export async function configure(ctx: HookContext) {
  await ctx.registerCheckpoints([{ id: "ready", message: "Waiting for Nextcloud to finish starting" }]);
  const mount = startMount(ctx.mounts);
  if (mount) {
    // A box that can't reach this folder still waits for Nextcloud, and a link says what's missing
    try {
      writeStartScript(mount);
    } catch {}
  }
  for (let attempt = 0; attempt < 170; attempt++) {
    if (await nextcloudUp(ctx)) {
      await ctx.emitCheckpoint("ready");
      return;
    }
    await ctx.sleep(5_000);
  }
  ctx.fail("Nextcloud didn't finish starting. Try again once it's running.");
}

// --- links -------------------------------------------------------------------

const readText = (path: string) => {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return undefined;
  }
};

/**
 * Whether Nextcloud is up and out of maintenance, by its own status page. With a certificate set in
 * TrueNAS its port answers https only, so a refusal over http is asked again over https.
 */
async function nextcloudUp(ctx: HookContext): Promise<boolean> {
  for (const base of [ctx.baseUrl, ctx.baseUrl.replace(/^http:/, "https:")]) {
    const options = { signal: AbortSignal.timeout(10_000), ...(base.startsWith("https:") ? insecure : {}) };
    const response = await fetch(`${base}/status.php`, options).catch(() => undefined);
    if (!response?.ok) {
      await response?.body?.cancel();
      continue;
    }
    const status = (await response.json().catch(() => undefined)) as { installed?: boolean; maintenance?: boolean } | undefined;
    return status?.installed === true && status.maintenance === false;
  }
  return false;
}

interface Link {
  appId: string;
  name: string;
  file: string;
  /** The address to give Nextcloud, from the one HexOS knows. */
  address?: (known: string) => Promise<string>;
  /** A secret the two apps share, for the start-up script to set. */
  secret?: () => Promise<string | undefined>;
  /** Whether the office needs Nextcloud's own address, for its requests back. */
  storage?: boolean;
  /** Whether the app answers yet: Nextcloud's check runs once, at its start. */
  ready?: (url: string) => Promise<boolean>;
}

const insecure = { tls: { rejectUnauthorized: false } } as RequestInit;

/** Euro-Office and ONLYOFFICE serve https only, on the server's default certificate. */
export const officeAddress = async (known: string) => known.replace(/^http:/, "https:").replace(/\/+$/, "");

/** An office is ready once its health check says true. Euro-Office takes minutes after an install. */
export async function officeReady(url: string): Promise<boolean> {
  const response = await fetch(`${url}/healthcheck`, { signal: AbortSignal.timeout(10_000), ...insecure }).catch(() => undefined);
  return (await response?.text().catch(() => ""))?.trim() === "true";
}

/**
 * The office's JWT_SECRET, read from its running container over the Docker socket, as OpenCloud's
 * link does: a hook can only read its own app's values.
 */
async function officeSecret(appId: string, service: string): Promise<string | undefined> {
  const docker = (path: string) => fetch(`http://docker${path}`, { unix: "/var/run/docker.sock", signal: AbortSignal.timeout(10_000) } as RequestInit);
  const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.project=ix-${appId}`, `com.docker.compose.service=${service}`] }));
  const found = (await (await docker(`/containers/json?filters=${filters}`)).json()) as Array<{ Id: string }>;
  if (!found[0]) return undefined;
  const { Config } = (await (await docker(`/containers/${found[0].Id}/json`)).json()) as { Config?: { Env?: string[] } };
  return Config?.Env?.find((line) => line.startsWith("JWT_SECRET="))?.slice("JWT_SECRET=".length);
}

/**
 * Collabora serves https once OpenCloud is on this server too (collabora/configure.ts), on the same
 * port, so Nextcloud asks over https when Collabora answers there.
 */
export async function collaboraAddress(known: string): Promise<string> {
  const https = known.replace(/^http:/, "https:").replace(/\/+$/, "");
  const response = await fetch(`${https}/hosting/discovery`, { signal: AbortSignal.timeout(15_000), ...insecure }).catch(() => undefined);
  await response?.body?.cancel();
  return response?.ok ? https : known;
}

// --- Authentik single sign-on -------------------------------------------------

/** The name/slug this link's own OAuth2 provider and application are kept under in Authentik. */
const AUTHENTIK_SLUG = "hexos-nextcloud";

/** One shared signing certificate, reused by every app this catalog connects to Authentik. */
const RSA_CERT_NAME = "hexos-oidc-signing";

// /** One shared signing certificate, reused by every app this catalog connects to Authentik. */
// const PQC_CERT_NAME = "hexos-pqc-signing";

/**
 * Nextcloud's own current HexOS Anywhere address(es), as full URLs - the redirect URI Authentik
 * accepts back has to match whatever address a visitor actually used to sign in, not just the LAN
 * one this hook ran with. Returns an empty list on a HexOS version with no readRemoteAddresses, or
 * while Anywhere is off, same as a fresh Nextcloud behaves today.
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
 * Authentik's own Anywhere address, if it has one - what Nextcloud's OIDC client should actually
 * use as its issuer, since that's reachable for anyone signing in, not just a visitor on the same
 * LAN this hook itself ran on. Confirmed against a live instance: Authentik serves its discovery
 * document and every endpoint in it (authorize, token, userinfo, jwks) consistently under whichever
 * host the request came in on, Anywhere address included, so this doesn't need its own fallback
 * logic beyond "use the LAN address if Authentik has no Anywhere address of its own yet".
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

/**
 * Authentik's non-expiring bootstrap token, read the same way its own dashboard widget does
 * (authentik/widget_status.ts): a hook can only see another app's mounts, never its secrets, so
 * this reaches for the file Authentik's own post-install hook already wrote there.
 */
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
// but Nextcloud's own ID-token verifier (web-token/jwt-framework) has no ML-DSA support yet, so a
// provider signed this way would leave Nextcloud unable to validate its own sign-in. Uncomment once
// that's confirmed supported.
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

/**
 * Creates (or updates, if this link already set one up) an OAuth2 provider and application in
 * Authentik for Nextcloud's own user_oidc app to use, generating the client id and secret itself
 * rather than trusting Authentik to echo a usable one back - its create response may mask the
 * secret, and this way there's nothing to re-read. Nextcloud's own side is finished the same way
 * every other link here finishes: write what's wanted, restart, and wait for occ to apply it.
 */
export async function authentik(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "locate", message: "Finding Authentik" },
    { id: "provider", message: "Setting up sign-in in Authentik" },
    { id: "restart", message: "Restarting Nextcloud to connect it" },
    { id: "confirm", message: "Checking Nextcloud connected to Authentik" },
  ]);

  const mount = startMount(ctx.mounts);
  if (!mount) ctx.fail("This Nextcloud can't connect to Authentik yet. Update its setup from the app's page, then try again.");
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

  // Registered for both: the LAN address this hook ran with, and this app's Anywhere address(es)
  // if any are already on - so sign-in works no matter which one a visitor actually used. Confirmed
  // against a live instance: with pretty URLs on (the default once mod_rewrite's RewriteBase is
  // set), Nextcloud's own redirect omits /index.php/ entirely, so both forms are registered for
  // every address rather than guessing which one this install generates.
  const addresses = [ctx.baseUrl.replace(/\/+$/, ""), ...(await anywhereAddresses(ctx))];
  const redirectUris = addresses.flatMap((address) => [
    { matching_mode: "strict" as const, url: `${address}/index.php/apps/user_oidc/code` },
    { matching_mode: "strict" as const, url: `${address}/apps/user_oidc/code` },
  ]);
  const clientId = `nextcloud-${createHash("sha256").update(ctx.baseUrl).digest("hex").slice(0, 12)}`;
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
    body: JSON.stringify({ name: "Nextcloud", slug: AUTHENTIK_SLUG, provider: provider.pk }),
  });
  if (!application) ctx.fail("Authentik didn't accept the application. Try again, or check its own setup.");
  await ctx.emitCheckpoint("provider");

  // Authentik's own Anywhere address, not the LAN one this hook ran with, so sign-in actually works
  // for whoever's using Nextcloud from outside the LAN too.
  const publicBase = await authentikPublicBase(ctx, base);
  const discoveryUri = `${publicBase}/application/o/${AUTHENTIK_SLUG}/.well-known/openid-configuration`;
  await apply(ctx, mount, {
    file: "authentik",
    wanted: `clientid=${clientId}\ndiscoveryuri=${discoveryUri}\n`,
    secret: clientSecret,
    already: "Nextcloud already uses this sign-in",
    unfinished: "Nextcloud didn't finish connecting to Authentik. It tries again each time it starts.",
  });
}

async function connect(ctx: HookContext, link: Link) {
  await ctx.registerCheckpoints([
    { id: "locate", message: `Finding ${link.name}` },
    { id: "restart", message: "Restarting Nextcloud to connect it" },
    { id: "confirm", message: `Checking Nextcloud connected to ${link.name}` },
  ]);

  const mount = startMount(ctx.mounts);
  if (!mount) ctx.fail(`This Nextcloud can't connect to ${link.name} yet. Update its setup from the app's page, then try again.`);
  const known = await ctx.getInstalledAppUrl(link.appId);
  if (!known) ctx.fail(`${link.name} isn't installed, or HexOS can't find its port`);
  const url = link.address ? await link.address(known!) : known;
  const secret = link.secret ? await link.secret().catch(() => undefined) : undefined;
  if (link.secret && !secret) ctx.fail(`HexOS couldn't read ${link.name}'s secret from its container`);
  if (link.ready) {
    let ready = await link.ready(url);
    for (let attempt = 0; attempt < 60 && !ready; attempt++) {
      await ctx.sleep(5_000);
      ready = await link.ready(url);
    }
    if (!ready) ctx.fail(`${link.name} hasn't finished starting. Try again once it's running.`);
  }
  await ctx.emitCheckpoint("locate");

  const storage = link.storage ? `storage=${ctx.baseUrl.replace(/\/+$/, "")}\n` : "";
  await apply(ctx, mount, {
    file: link.file,
    // A new secret counts as a new wish, and only its hash stays on disk
    wanted: `url=${url}\n${storage}${secret ? `secret=${createHash("sha256").update(secret).digest("hex")}\n` : ""}`,
    secret,
    already: `Nextcloud already uses this ${link.name}`,
    unfinished: `Nextcloud didn't finish connecting to ${link.name}. It tries again each time it starts.`,
  });
}

interface Wanted {
  file: string;
  wanted: string;
  /** An office's secret, kept beside the wish for the start script. Only its hash is in `wanted`. */
  secret?: string;
  /** Said when Nextcloud already has it, and no restart is needed. */
  already: string;
  /** Said when Nextcloud restarted and didn't take it. */
  unfinished: string;
}

/** Writes what a link wants, restarts Nextcloud so its script applies it, and waits until it has. */
async function apply(ctx: HookContext, mount: ContextMount, { file, wanted, secret, already, unfinished }: Wanted) {
  writeStartScript(mount);
  const state = `${mount.localPath}/${STATE_DIR}`;
  const applied = () => readText(`${state}/${file}.applied`) === wanted;
  if (secret && !applied()) {
    writeFileSync(`${state}/${file}.secret`, secret, { mode: 0o600 });
    own(`${state}/${file}.secret`);
  }
  writeFileSync(`${state}/${file}.wanted`, wanted, { mode: 0o640 });
  own(`${state}/${file}.wanted`);

  if (applied()) {
    await ctx.skipCheckpoint("restart", already);
  } else {
    if (typeof ctx.restartApp !== "function") ctx.fail("This server's HexOS needs an update before it can change Nextcloud's settings. Try again after it updates.");
    await ctx.restartApp();
    await ctx.emitCheckpoint("restart");
    let done = false;
    for (let attempt = 0; attempt < 90 && !done; attempt++) {
      await ctx.sleep(5_000);
      done = applied() && (await nextcloudUp(ctx));
    }
    if (!done) {
      const log = (readText(`${state}/start.log`) ?? "").trim().split("\n").slice(-4).join(" ").slice(0, 400);
      ctx.fail(unfinished, log ? [{ label: "Reason", value: log }] : []);
    }
  }
  await ctx.emitCheckpoint("confirm");
}

export const collabora = (ctx: HookContext) => connect(ctx, { appId: "collabora", name: "Collabora", file: "collabora", address: collaboraAddress });
export const eurooffice = (ctx: HookContext) =>
  connect(ctx, { appId: "eurooffice-document-server", name: "Euro-Office", file: "eurooffice", address: officeAddress, storage: true, ready: officeReady, secret: () => officeSecret("eurooffice-document-server", "eurooffice") });
export const onlyoffice = (ctx: HookContext) =>
  connect(ctx, { appId: "onlyoffice-document-server", name: "ONLYOFFICE", file: "onlyoffice", address: officeAddress, storage: true, ready: officeReady, secret: () => officeSecret("onlyoffice-document-server", "onlyoffice") });
export const drawio = (ctx: HookContext) => connect(ctx, { appId: "drawio", name: "Draw.io", file: "drawio" });
export const paperless = (ctx: HookContext) => connect(ctx, { appId: "paperless-ngx", name: "Paperless", file: "paperless" });
export const ollama = (ctx: HookContext) => connect(ctx, { appId: "ollama", name: "Ollama", file: "ollama" });

// --- its Anywhere address ------------------------------------------------------

/** A name that is safe in the wanted file, which the start script reads word by word. */
const HOSTNAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

/**
 * Lets Nextcloud open at its Anywhere addresses, which it otherwise refuses as an untrusted domain.
 * HexOS runs this again whenever the app's addresses change, and with none left the names come back
 * out. Nextcloud is restarted only when the list differs from the one it has.
 */
export async function anywhere(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "names", message: "Reading this app's Anywhere addresses" },
    { id: "restart", message: "Restarting Nextcloud to use them" },
    { id: "confirm", message: "Checking Nextcloud took the change" },
  ]);
  const read = await ctx.readRemoteAddresses?.();
  if (!read) ctx.fail("This server's HexOS needs an update before Nextcloud can open at an Anywhere address. Try again after it updates.");
  const mount = startMount(ctx.mounts);
  if (!mount) ctx.fail("This Nextcloud can't be told its Anywhere address yet. Update its setup from the app's page, then try again.");
  const names = read.names.filter((name) => HOSTNAME.test(name)).sort();
  await ctx.emitCheckpoint("names");

  // A Nextcloud that never had an address has nothing to take back out
  if (names.length === 0 && readText(`${mount.localPath}/${STATE_DIR}/anywhere.applied`) === undefined) {
    await ctx.skipCheckpoint("restart", "This app has no Anywhere address");
    await ctx.skipCheckpoint("confirm");
    return;
  }
  await apply(ctx, mount, {
    file: "anywhere",
    wanted: `names=${names.join(" ")}\n`,
    already: "Nextcloud already uses these addresses",
    unfinished: "Nextcloud didn't take its Anywhere address. It tries again each time it starts.",
  });
}
