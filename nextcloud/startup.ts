// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { createHash } from "node:crypto";
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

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

# occ answers a setting that isn't there the way it answers a failure, unless it gets a default value.
# So with one, an empty answer is an empty setting, and only a read that failed returns an error.
office_setting() { occ_try config:app:get richdocuments "$1" --default-value= 2>/dev/null; }
was_set() { grep -qxF -e "$1" "$dir/collabora.set" 2>/dev/null; }
note_set() { [ -z "$1" ] || was_set "$1" || printf '%s\\n' "$1" >>"$dir/collabora.set"; }

# public= is the address Collabora has the browser load documents from, when that is its Anywhere
# address, and callback= is then Nextcloud's home address: Collabora would otherwise call Nextcloud at
# the visitor's Anywhere address, where Require sign-in refuses it. collabora.set lists every address
# set here, so one the owner typed is told apart and kept.
# richdocuments writes public_wopi_url itself, from what Collabora announces, each time activate-config
# runs or its settings are saved. So that value is listed too. One that isn't listed may be the owner's:
# it waits in collabora.public from before activate-config until it is read back, so a run that stops in
# between still puts it back at the next start.
apply_collabora() {
  url=$(value_of "$1" url)
  [ -n "$url" ] || return 1
  public=$(value_of "$1" public)
  callback=$(value_of "$1" callback)
  rm -f "$dir/collabora.refused" "$dir/collabora.kept"
  # First, so an occ that doesn't work yet isn't read as a Nextcloud with no address
  app_on richdocuments || return 1
  current=$(office_setting wopi_url) || return 1
  applied=$(value_of "$dir/collabora.applied" url 2>/dev/null)
  applied_public=$(value_of "$dir/collabora.applied" public 2>/dev/null)
  case "\${current%/}" in
    "" | "\${url%/}" | "\${applied%/}") ;;
    # Nextcloud's own built-in editor, which the link has always replaced
    */richdocumentscode*) ;;
    *)
      if ! was_set "\${current%/}"; then
        echo "kept the editor address set in Nextcloud"
        cp "$1" "$dir/collabora.refused"
        rm -f "$1"
        return 1
      fi
      ;;
  esac
  shown=$(cat "$dir/collabora.public" 2>/dev/null)
  [ -n "$shown" ] || shown=$(office_setting public_wopi_url) || return 1
  shown=\${shown%/}
  # Without an editor of its own, or with the built-in one, Nextcloud's public address is only a leftover
  case "\${current%/}" in "" | */richdocumentscode*) shown= ;; esac
  case "$shown" in "\${url%/}" | "\${applied%/}" | "\${public%/}" | "\${applied_public%/}") shown= ;; esac
  if was_set "$shown"; then shown=; fi
  typed=$(office_setting wopi_callback_url) || return 1
  # Nothing is saved or dropped before this, so after a failed read the next start reads the owner's address anew
  [ -n "$shown" ] || rm -f "$dir/collabora.public"
  if [ -n "$typed" ] && ! was_set "$typed"; then callback=$typed; else note_set "$callback"; fi
  note_set "\${url%/}"
  note_set "\${public%/}"
  # From here on Nextcloud's settings change, so the last record isn't true any more. Without it, going back to
  # what it says is applied again. Its addresses are listed first, since they were set here.
  note_set "\${applied%/}"
  note_set "\${applied_public%/}"
  rm -f "$dir/collabora.applied"
  # Over https Collabora serves the server's self-signed certificate
  verify=no
  case "$url" in https:*) verify=yes ;; esac
  occ_try config:app:set richdocuments disable_certificate_verification --value="$verify" &&
    occ_try config:app:set richdocuments wopi_url --value="$url" &&
    if [ -n "$shown" ]; then
      printf '%s\\n' "$shown" >"$dir/collabora.public"
    else
      occ_try config:app:set richdocuments public_wopi_url --value="\${public:-$url}"
    fi &&
    if [ -n "$callback" ]; then
      occ_try richdocuments:activate-config --callback-url="$callback"
    else
      occ_try richdocuments:activate-config
    fi || {
      # It writes the public address last, so a failed check leaves the owner's in place and the copy isn't needed
      held=$(office_setting public_wopi_url)
      [ -z "$shown" ] || [ "\${held%/}" != "$shown" ] || rm -f "$dir/collabora.public"
      return 1
    }
  if ! announced=$(office_setting public_wopi_url) && [ -z "$shown" ]; then
    # Nobody saw what activate-config wrote, so a listed address goes over it. One that isn't listed at the
    # next start is then the owner's.
    occ_try config:app:set richdocuments public_wopi_url --value="\${public:-$url}"
    return 1
  fi
  if [ -n "$shown" ] && [ "$shown" = "\${announced%/}" ]; then
    rm -f "$dir/collabora.public"
    return 0
  fi
  note_set "\${announced%/}"
  [ -n "$shown" ] || return 0
  occ_try config:app:set richdocuments public_wopi_url --value="$shown"
  [ "$(office_setting public_wopi_url)" = "$shown" ] || return 1
  echo "kept the public editor address found in Nextcloud"
  mv "$dir/collabora.public" "$dir/collabora.kept"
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
const nextcloudUp = async (ctx: HookContext) => (await nextcloudHome(ctx)) !== undefined;

/** The home address Nextcloud answers at, over http or https, once it is up. */
async function nextcloudHome(ctx: HookContext): Promise<string | undefined> {
  for (const base of [ctx.baseUrl, ctx.baseUrl.replace(/^http:/, "https:")]) {
    const options = { signal: AbortSignal.timeout(10_000), ...(base.startsWith("https:") ? insecure : {}) };
    const response = await fetch(`${base}/status.php`, options).catch(() => undefined);
    if (!response?.ok) {
      await response?.body?.cancel();
      continue;
    }
    const status = (await response.json().catch(() => undefined)) as { installed?: boolean; maintenance?: boolean } | undefined;
    return status?.installed === true && status.maintenance === false ? base.replace(/\/+$/, "") : undefined;
  }
  return undefined;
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
  /** The address the app answered at, and more lines for the wanted file. Instead of `address`. */
  answers?: (known: string) => Promise<{ url: string; lines: string }>;
  /** Said when the start script kept an address the owner typed in Nextcloud. */
  refused?: string;
}

const insecure = { tls: { rejectUnauthorized: false } } as RequestInit;

/** Euro-Office and ONLYOFFICE serve https only, on the server's default certificate. */
export const officeAddress = async (known: string) => known.replace(/^http:/, "https:").replace(/\/+$/, "");

/** An office is ready once its health check says true. Euro-Office takes minutes after an install. */
export async function officeReady(url: string): Promise<boolean> {
  const response = await fetch(`${url}/healthcheck`, { signal: AbortSignal.timeout(10_000), ...insecure }).catch(() => undefined);
  return (await response?.text().catch(() => ""))?.trim() === "true";
}

const officeSecret = async (appId: string, service: string) => (await containerEnv(appId, service, "JWT_SECRET")) ?? undefined;

/**
 * An env of another app, such as an office's JWT_SECRET, read from its running container over the
 * Docker socket, as OpenCloud's link does: a hook can only read its own app's values. Null when no
 * container runs, as while the app is being updated.
 */
async function containerEnv(appId: string, service: string, name: string): Promise<string | null | undefined> {
  const docker = (path: string) => fetch(`http://docker${path}`, { unix: "/var/run/docker.sock", signal: AbortSignal.timeout(10_000) } as RequestInit);
  const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.project=ix-${appId}`, `com.docker.compose.service=${service}`] }));
  const found = (await (await docker(`/containers/json?filters=${filters}`)).json()) as Array<{ Id: string }>;
  if (!found[0]) return null;
  const { Config } = (await (await docker(`/containers/${found[0].Id}/json`)).json()) as { Config?: { Env?: string[] } };
  return Config?.Env?.find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1);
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

/** The address Collabora has the browser load documents from, or undefined while it doesn't answer. */
async function collaboraAnnounces(url: string): Promise<URL | undefined> {
  const response = await fetch(`${url.replace(/\/+$/, "")}/hosting/discovery`, { signal: AbortSignal.timeout(15_000), ...insecure }).catch(() => undefined);
  const source = (await response?.text().catch(() => ""))?.match(/urlsrc="(https?:\/\/[^"/]+)/)?.[1];
  return source && URL.canParse(source) ? new URL(source) : undefined;
}

/**
 * Once Collabora announces its Anywhere address (collabora/anywhere.ts), Nextcloud is told that address
 * and its own home address for Collabora to call. Collabora at home, or at an address the owner gave
 * it, adds nothing. HexOS runs this link and Collabora's own step at the same time when Collabora's
 * address changes or its setup was updated. So while Collabora is marked as moved (HEXOS_ANYWHERE) and
 * announces an old Anywhere address, or the home address an update wrote back, its step isn't done yet.
 * A Collabora that doesn't answer, or whose mark can't be read, says nothing about where it is: it is
 * asked again, and Nextcloud keeps its settings when that doesn't help.
 */
async function collaboraAnywhere(ctx: HookContext, known: string): Promise<{ url: string; lines: string }> {
  let answered = false;
  for (let attempt = 0; attempt < 36; attempt++) {
    if (attempt > 0) await ctx.sleep(5_000);
    // Asked each time: while Collabora restarts, one that serves https looks like one that doesn't
    const url = await collaboraAddress(known);
    const announced = await collaboraAnnounces(url);
    if (!announced) continue;
    const names = (await ctx.readRemoteAddresses?.("collabora"))?.names ?? [];
    if (names.some((name) => name.toLowerCase() === announced.hostname)) {
      const home = await nextcloudHome(ctx);
      if (home) return { url, lines: `public=${announced.origin}\ncallback=${home}\n` };
      continue;
    }
    const moved = await containerEnv("collabora", "collabora", "HEXOS_ANYWHERE").catch(() => null);
    if (moved === null) continue;
    answered = true;
    const unsettled = moved !== undefined && (announced.hostname === moved || announced.host === new URL(known).host);
    if (!unsettled) return { url, lines: "" };
  }
  if (!answered) ctx.fail("HexOS couldn't read which address Collabora uses, so Nextcloud keeps its settings. Try again once Collabora is running.");
  return ctx.fail("Collabora still uses an old Anywhere address, so Nextcloud keeps its settings. Run Enable Anywhere for Collabora or Use its home address from Collabora's page, then try again.");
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
  // First, since it waits for an app that is restarting
  const answer = link.answers ? await link.answers(known!) : undefined;
  const url = answer?.url ?? (link.address ? await link.address(known!) : known);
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
    wanted: `url=${url}\n${answer?.lines ?? ""}${storage}${secret ? `secret=${createHash("sha256").update(secret).digest("hex")}\n` : ""}`,
    secret,
    refused: link.refused,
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
  /** Said when the start script kept an address the owner typed in Nextcloud. */
  refused?: string;
  /** Said when the step ends well. */
  note?: string;
}

/** Writes what a link wants, restarts Nextcloud so its script applies it, and waits until it has. */
async function apply(ctx: HookContext, mount: ContextMount, { file, wanted, secret, already, unfinished, refused, note }: Wanted) {
  writeStartScript(mount);
  const state = `${mount.localPath}/${STATE_DIR}`;
  rmSync(`${state}/${file}.refused`, { force: true });
  const applied = () => readText(`${state}/${file}.applied`) === wanted;
  if (secret && !applied()) {
    writeFileSync(`${state}/${file}.secret`, secret, { mode: 0o600 });
    own(`${state}/${file}.secret`);
  }
  writeFileSync(`${state}/${file}.wanted`, wanted, { mode: 0o640 });
  own(`${state}/${file}.wanted`);

  let said = note;
  if (applied()) {
    await ctx.skipCheckpoint("restart", already);
  } else {
    if (typeof ctx.restartApp !== "function") ctx.fail("This server's HexOS needs an update before it can change Nextcloud's settings. Try again after it updates.");
    await ctx.restartApp();
    await ctx.emitCheckpoint("restart");
    let done = false;
    for (let attempt = 0; attempt < 90 && !done; attempt++) {
      await ctx.sleep(5_000);
      if (refused && readText(`${state}/${file}.refused`) === wanted) ctx.fail(refused);
      done = applied() && (await nextcloudUp(ctx));
    }
    if (!done) {
      const log = (readText(`${state}/start.log`) ?? "").trim().split("\n").slice(-4).join(" ").slice(0, 400);
      ctx.fail(unfinished, log ? [{ label: "Reason", value: log }] : []);
    }
    const kept = readText(`${state}/${file}.kept`)?.trim();
    if (kept) said = `Documents still load from ${kept}, a public address in Nextcloud that HexOS has no record of setting, so HexOS left it as it is.`;
  }
  await ctx.emitCheckpoint("confirm", said);
}

export const collabora = (ctx: HookContext) =>
  connect(ctx, {
    appId: "collabora",
    name: "Collabora",
    file: "collabora",
    answers: (known) => collaboraAnywhere(ctx, known),
    refused: "Nextcloud uses an editor address you set yourself, so HexOS left it as it is. Clear it in Nextcloud's Office settings to connect Collabora.",
  });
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

/** What is still missing before a linked Collabora opens documents at Nextcloud's Anywhere address. */
async function collaboraNote(ctx: HookContext, mount: ContextMount): Promise<string | undefined> {
  const linked = readText(`${mount.localPath}/${STATE_DIR}/collabora.applied`);
  if (linked === undefined || /^public=/m.test(linked)) return undefined;
  const names = (await ctx.readRemoteAddresses!("collabora").catch(() => undefined))?.names;
  if (!names) return undefined;
  const turnOn = names.length === 0 ? "turn on HexOS Anywhere for Collabora too, then " : "";
  return `To open documents at this address, ${turnOn}run Enable Anywhere for Collabora from Collabora's page.`;
}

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
    note: names.length > 0 ? await collaboraNote(ctx, mount) : undefined,
    wanted: `names=${names.join(" ")}\n`,
    already: "Nextcloud already uses these addresses",
    unfinished: "Nextcloud didn't take its Anywhere address. It tries again each time it starts.",
  });
}
