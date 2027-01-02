// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

import type { ContextMount, HookContext } from "../_lib/hook_context";

/**
 * Apps in this catalog worth checking for and monitoring automatically. Generated from
 * _lib/detected_apps_catalog.ts - the single source of truth shared with homepage/detect_apps.ts
 * - by `bun _lib/generate_detected_apps.ts`. Edit that file and regenerate, don't hand-edit this list.
 */
// --- generated:candidates:start (from _lib/detected_apps_catalog.ts via `bun _lib/generate_detected_apps.ts` - do not hand-edit) ---
const CANDIDATES: [id: string, name: string][] = [
  ["actual-budget", "Actual Budget"],
  ["adguard-home", "AdGuard Home"],
  ["affine", "AFFiNE"],
  ["anything-llm", "AnythingLLM"],
  ["ark-survival-evolved", "ARK: Survival Evolved"],
  ["audiobookshelf", "Audiobookshelf"],
  ["authentik", "Authentik"],
  ["bazarr", "Bazarr"],
  ["bentopdf", "BentoPDF"],
  ["bindarr", "Bindarr"],
  ["blinko", "Blinko"],
  ["borgwarehouse", "BorgWarehouse"],
  ["calagopus", "Calagopus"],
  ["call-of-duty-4", "Call of Duty 4: Modern Warfare"],
  ["chaptarr", "Chaptarr"],
  ["code-server", "code-server"],
  ["collabora", "Collabora"],
  ["conan-exiles", "Conan Exiles Enhanced"],
  ["convertx", "ConvertX"],
  ["counter-strike-2", "Counter-Strike 2"],
  ["crafty-4", "Crafty 4"],
  ["deluge", "Deluge"],
  ["donetick", "Donetick"],
  ["dont-starve-together", "Don't Starve Together"],
  ["dozzle", "Dozzle"],
  ["drawio", "Draw.io"],
  ["emby", "Emby"],
  ["enshrouded", "Enshrouded"],
  ["eurooffice-document-server", "EuroOffice Document Server"],
  ["excalidraw", "Excalidraw"],
  ["factorio", "Factorio"],
  ["firefly-iii", "Firefly III"],
  ["fladder", "Fladder"],
  ["flaresolverr", "FlareSolverr"],
  ["forgejo", "Forgejo"],
  ["freshrss", "FreshRSS"],
  ["frigate", "Frigate"],
  ["gatus", "Gatus"],
  ["handbrake", "Handbrake"],
  ["hermes-agent", "Hermes"],
  ["home-assistant", "Home Assistant"],
  ["homepage", "Homepage"],
  ["hytale", "Hytale"],
  ["immich", "Immich"],
  ["jellyfin", "Jellyfin"],
  ["jellystat", "Jellystat"],
  ["karakeep", "Karakeep"],
  ["kavita", "Kavita"],
  ["kodi", "Kodi"],
  ["languagetool", "LanguageTool"],
  ["left-4-dead-2", "Left 4 Dead 2"],
  ["lidarr", "Lidarr"],
  ["linkwarden", "Linkwarden"],
  ["lubelogger", "LubeLogger"],
  ["maintainerr", "Maintainerr"],
  ["mealie", "Mealie"],
  ["memos", "Memos"],
  ["minecraft", "Minecraft"],
  ["minecraft-bedrock", "Minecraft Bedrock"],
  ["mkvtoolnix", "MKVToolNix"],
  ["n8n", "n8n"],
  ["navidrome", "Navidrome"],
  ["nevu", "Nevu"],
  ["nextcloud", "Nextcloud"],
  ["nginx-proxy-manager", "Nginx Proxy Manager"],
  ["ntfy", "ntfy"],
  ["nzbget", "NZBGet"],
  ["ollama", "Ollama"],
  ["onlyoffice-document-server", "ONLYOFFICE Document Server"],
  ["open-webui", "Open WebUI"],
  ["openclaw", "OpenClaw"],
  ["opencloud", "OpenCloud"],
  ["opencode", "opencode"],
  ["pairdrop", "PairDrop"],
  ["palworld", "Palworld Server"],
  ["paperless-ngx", "Paperless-ngx"],
  ["peanut", "Peanut"],
  ["pelican", "Pelican"],
  ["pelican-panel", "Pelican Panel"],
  ["pelican-wings", "Pelican Wings"],
  ["photostructure", "PhotoStructure"],
  ["pihole", "Pi-hole"],
  ["planka", "Planka"],
  ["plex", "Plex"],
  ["portracker", "Portracker"],
  ["profilarr", "Profilarr"],
  ["project-zomboid", "Project Zomboid"],
  ["prowlarr", "Prowlarr"],
  ["pterodactyl", "Pterodactyl"],
  ["pterodactyl-panel", "Pterodactyl Panel"],
  ["pterodactyl-wings", "Pterodactyl Wings"],
  ["qbittorrent", "qBittorrent"],
  ["qui", "qui"],
  ["rackula", "Rackula"],
  ["radarr", "Radarr"],
  ["ratelog", "Ratelog"],
  ["return-to-moria", "Return to Moria"],
  ["ripping-machine", "Automatic Ripping Machine"],
  ["romm", "RomM"],
  ["runescape-dragonwilds", "RuneScape: Dragonwilds"],
  ["rust", "Rust"],
  ["rust-desk", "RustDesk"],
  ["rust-desk-relay", "RustDesk Relay"],
  ["sabnzbd", "SABnzbd"],
  ["satisfactory-server", "Satisfactory Server"],
  ["scrutiny", "Scrutiny"],
  ["scrypted", "Scrypted"],
  ["searxng", "SearXNG"],
  ["seerr", "Seerr"],
  ["seven-days-to-die", "7 Days to Die"],
  ["snapotter", "SnapOtter"],
  ["sonarr", "Sonarr"],
  ["sons-of-the-forest", "Sons of the Forest"],
  ["sparkyfitness", "SparkyFitness"],
  ["speech-to-text", "Speech to Text"],
  ["sportarr", "Sportarr"],
  ["stardew-valley", "Stardew Valley"],
  ["subnautica-nitrox", "Subnautica (Nitrox)"],
  ["sure", "Sure"],
  ["swiparr", "Swiparr"],
  ["syncthing", "Syncthing"],
  ["tautulli", "Tautulli"],
  ["terraria", "Terraria"],
  ["terraria-tshock", "Terraria (TShock)"],
  ["the-lounge", "The Lounge"],
  ["tiny-media-manager", "Tiny Media Manager"],
  ["tmodloader", "tModLoader"],
  ["trilium-notes", "Trilium Notes"],
  ["unifi-protect-backup", "UniFi Protect Backup"],
  ["uptime-kuma", "Uptime Kuma"],
  ["v-rising", "V Rising"],
  ["valheim", "Valheim"],
  ["vaultwarden", "Vaultwarden"],
  ["vikunja", "Vikunja"],
  ["warracker", "Warracker"],
  ["wiki-js", "Wiki.js"],
  ["windrose", "Windrose"],
  ["wyoming-piper", "Wyoming Piper"],
];
// --- generated:candidates:end ---

/**
 * These speak a raw protocol over their main port, not HTTP, so an HTTP request against
 * them would misreport a healthy server as down. Checked with a plain TCP connection instead.
 * UDP-only ids (minecraft-bedrock, valheim, palworld, factorio, rust, ark-survival-evolved,
 * satisfactory-server, project-zomboid, and the other dedicated game servers) are left out of
 * this set too -- a TCP connect to a UDP-only port fails even when the server is healthy, and
 * Gatus's own "[CONNECTED] == true" check on a udp:// endpoint only proves the local socket
 * could send, never that anything on the other end is listening, so neither check would be
 * trustworthy. Generated from _lib/detected_apps_catalog.ts (protocol: "tcp") the same way
 * CANDIDATES above is - edit that file and regenerate, don't hand-edit this set.
 */
// --- generated:tcp-candidates:start (from _lib/detected_apps_catalog.ts via `bun _lib/generate_detected_apps.ts` - do not hand-edit) ---
const TCP_CANDIDATES = new Set(["minecraft", "rust-desk", "rust-desk-relay", "speech-to-text", "terraria", "terraria-tshock", "tmodloader", "wyoming-piper"]);
// --- generated:tcp-candidates:end ---

/**
 * Groups each endpoint under the same category Homepage files its tile under, rather than one
 * flat "Detected by HexOS" bucket, so the two stay easy to cross-reference. Generated from
 * _lib/detected_apps_catalog.ts the same way CANDIDATES above is - edit that file and regenerate,
 * don't hand-edit this map.
 */
// --- generated:category:start (from _lib/detected_apps_catalog.ts via `bun _lib/generate_detected_apps.ts` - do not hand-edit) ---
const CATEGORY: Record<string, string> = {
  "actual-budget": "Productivity",
  "adguard-home": "Networking",
  "affine": "Productivity",
  "anything-llm": "AI",
  "ark-survival-evolved": "Games",
  "audiobookshelf": "Media",
  "authentik": "Documents & Security",
  "bazarr": "Media",
  "bentopdf": "Productivity",
  "bindarr": "Media",
  "blinko": "Productivity",
  "borgwarehouse": "Infrastructure",
  "calagopus": "Games",
  "call-of-duty-4": "Games",
  "chaptarr": "Media",
  "code-server": "Development",
  "collabora": "Documents & Security",
  "conan-exiles": "Games",
  "convertx": "Productivity",
  "counter-strike-2": "Games",
  "crafty-4": "Games",
  "deluge": "Downloads",
  "donetick": "Productivity",
  "dont-starve-together": "Games",
  "dozzle": "Infrastructure",
  "drawio": "Productivity",
  "emby": "Media",
  "enshrouded": "Games",
  "eurooffice-document-server": "Documents & Security",
  "excalidraw": "Productivity",
  "factorio": "Games",
  "firefly-iii": "Productivity",
  "fladder": "Media",
  "flaresolverr": "Downloads",
  "forgejo": "Development",
  "freshrss": "Productivity",
  "frigate": "Documents & Security",
  "gatus": "Infrastructure",
  "handbrake": "Media",
  "hermes-agent": "AI",
  "home-assistant": "Home Automation",
  "homepage": "Infrastructure",
  "hytale": "Games",
  "immich": "Media",
  "jellyfin": "Media",
  "jellystat": "Media",
  "karakeep": "Productivity",
  "kavita": "Media",
  "kodi": "Media",
  "languagetool": "Productivity",
  "left-4-dead-2": "Games",
  "lidarr": "Media",
  "linkwarden": "Productivity",
  "lubelogger": "Productivity",
  "maintainerr": "Media",
  "mealie": "Media",
  "memos": "Productivity",
  "minecraft": "Games",
  "minecraft-bedrock": "Games",
  "mkvtoolnix": "Media",
  "n8n": "Automation",
  "navidrome": "Media",
  "nevu": "Productivity",
  "nextcloud": "Documents & Security",
  "nginx-proxy-manager": "Networking",
  "ntfy": "Infrastructure",
  "nzbget": "Downloads",
  "ollama": "AI",
  "onlyoffice-document-server": "Documents & Security",
  "open-webui": "AI",
  "openclaw": "AI",
  "opencloud": "Documents & Security",
  "opencode": "Development",
  "pairdrop": "Productivity",
  "palworld": "Games",
  "paperless-ngx": "Documents & Security",
  "peanut": "Infrastructure",
  "pelican": "Games",
  "pelican-panel": "Games",
  "pelican-wings": "Games",
  "photostructure": "Media",
  "pihole": "Networking",
  "planka": "Productivity",
  "plex": "Media",
  "portracker": "Infrastructure",
  "profilarr": "Media",
  "project-zomboid": "Games",
  "prowlarr": "Downloads",
  "pterodactyl": "Games",
  "pterodactyl-panel": "Games",
  "pterodactyl-wings": "Games",
  "qbittorrent": "Downloads",
  "qui": "Downloads",
  "rackula": "Infrastructure",
  "radarr": "Media",
  "ratelog": "Media",
  "return-to-moria": "Games",
  "ripping-machine": "Media",
  "romm": "Games",
  "runescape-dragonwilds": "Games",
  "rust": "Games",
  "rust-desk": "Infrastructure",
  "rust-desk-relay": "Infrastructure",
  "sabnzbd": "Downloads",
  "satisfactory-server": "Games",
  "scrutiny": "Infrastructure",
  "scrypted": "Home Automation",
  "searxng": "Productivity",
  "seerr": "Media",
  "seven-days-to-die": "Games",
  "snapotter": "Productivity",
  "sonarr": "Media",
  "sons-of-the-forest": "Games",
  "sparkyfitness": "Productivity",
  "speech-to-text": "Home Automation",
  "sportarr": "Media",
  "stardew-valley": "Games",
  "subnautica-nitrox": "Games",
  "sure": "Productivity",
  "swiparr": "Media",
  "syncthing": "Productivity",
  "tautulli": "Media",
  "terraria": "Games",
  "terraria-tshock": "Games",
  "the-lounge": "Productivity",
  "tiny-media-manager": "Media",
  "tmodloader": "Games",
  "trilium-notes": "Productivity",
  "unifi-protect-backup": "Networking",
  "uptime-kuma": "Infrastructure",
  "v-rising": "Games",
  "valheim": "Games",
  "vaultwarden": "Documents & Security",
  "vikunja": "Productivity",
  "warracker": "Productivity",
  "wiki-js": "Productivity",
  "windrose": "Games",
  "wyoming-piper": "Home Automation",
};
// --- generated:category:end ---

const DEFAULT_CATEGORY = "Other";

function dataMount(mounts: ContextMount[]): ContextMount | undefined {
  return mounts.find((m) => m.containerPath === "/app/data");
}

/** A YAML double-quoted scalar escapes the same way a JSON string does. */
function quote(value: string): string {
  return JSON.stringify(value);
}

/**
 * The TrueNAS chart's own config.yaml (sibling of this hook's own hexos-detected.yaml, in the
 * same config.d/) ships a placeholder endpoint checking Gatus's own health, named "dummy" -
 * written once by the chart's init container, confirmed never rewritten afterward. Strips just
 * that one entry wherever it appears, leaving any other endpoint the owner added there by hand
 * untouched - a no-op once it's already gone.
 */
function stripChartDummyEndpoint(configDir: string) {
  const path = `${configDir}/config.yaml`;
  if (!existsSync(path)) return;
  const text = readFileSync(path, "utf-8");
  const withoutDummy = text.replace(
    /^endpoints:\n {2}- conditions:\n(?: {6}- .*\n)+ {4}name: dummy\n {4}url: .*\n/m,
    "",
  );
  if (withoutDummy !== text) writeFileSync(path, withoutDummy, { mode: 0o640 });
}

const CANDIDATE_NAMES = new Map(CANDIDATES);

/**
 * Extracts the {id, url} pairs HexOS previously wrote to hexos-detected.yaml, by the
 * "# hexos:id=X" comment the endpoint builder below puts above every entry. Used to carry a
 * previously-detected app's endpoint forward on a run that can't currently reach it (see run()).
 */
function parsePreviousEndpoints(text: string): Map<string, string> {
  const result = new Map<string, string>();
  const re = /# hexos:id=(\S+)[\s\S]*?\n {4}url: (".*?")\n/g;
  for (const m of text.matchAll(re)) {
    try {
      result.set(m[1], JSON.parse(m[2]));
    } catch {
      // malformed entry from a hand-edit - skip it rather than fail the whole run
    }
  }
  return result;
}

const INSECURE_TLS = { tls: { rejectUnauthorized: false } } as RequestInit;

/**
 * getInstalledAppUrl's own contract always returns "http://", but confirmed live: once an app has
 * an Anywhere relay domain and certificate configured, its published port switches to serving TLS
 * only - a plain HTTP request against it fails at the protocol level (Vaultwarden: curl got
 * "Received HTTP/0.9 when not allowed" over plain HTTP, 200 OK over HTTPS on the same port), which
 * would otherwise make this falsely report a perfectly healthy app as down ([CONNECTED] == false -
 * no valid HTTP response was ever received to judge a status code from). `redirect: "manual"`
 * matters here - Nextcloud's own HTTP port redirects straight to an "https://" URL with no TLS
 * listener there (see ignore-redirect below), and following that redirect would make this wrongly
 * swap Nextcloud to https too; a redirect response still counts as "http worked". Tries the url
 * HexOS gave us first, since that's correct for the overwhelming majority of apps - only swaps to
 * https on the same host:port when the plain HTTP request fails outright. TLS errors are ignored
 * the same way arm/configure.ts and collabora/configure.ts already do for their own probes, since a
 * self-signed relay cert is expected - this only decides the endpoint's scheme, Gatus's own
 * `insecure: true` (below) is still what lets the real check through.
 */
async function resolveScheme(url: string): Promise<string> {
  const reachable = (candidate: string) =>
    fetch(candidate, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(3000), ...INSECURE_TLS })
      .then(() => true)
      .catch(() => false);

  if (await reachable(url)) return url;
  const httpsUrl = url.replace(/^http:/, "https:");
  return (await reachable(httpsUrl)) ? httpsUrl : url;
}

/** Same hostname:443 convention plex/anywhere.ts already uses for an Anywhere address - the relay is HTTPS-only. */
const HOSTNAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

/**
 * An app's Anywhere address, when it has one turned on - readRemoteAddresses is missing on an older
 * box, and empty names means the app itself has no Anywhere address configured, both of which just
 * mean "fall back to the local address" to the caller. Never called for a TCP_CANDIDATES id (see
 * run()) - Anywhere's relay is HTTP(S)-only, so there's no meaningful Anywhere address for a raw TCP
 * game server to monitor instead of its own LAN port.
 */
async function anywhereUrl(ctx: HookContext, id: string): Promise<string | undefined> {
  const read = await ctx.readRemoteAddresses?.(id).catch(() => undefined);
  const name = read?.names.find((n) => HOSTNAME.test(n));
  return name ? `https://${name}:443` : undefined;
}

/** Reads the "prefer_anywhere" input, defaulting to off (the local IP address). */
function readPreferAnywhere(ctx: HookContext): boolean {
  const raw = ctx.getInput<boolean | string | undefined>("prefer_anywhere");
  return typeof raw === "string" ? raw === "true" : (raw ?? false);
}

/**
 * Written as its own file in Gatus's config.d/ rather than touching the owner's own config,
 * so it never clobbers anything they wrote by hand - except the chart's own "dummy" placeholder
 * endpoint, stripped out the first time this runs (see stripChartDummyEndpoint). Confirmed
 * against a live instance: Gatus only merges config.d/ at startup, not on a live file change,
 * so this restarts Gatus itself to apply it - still a single click from the user's side.
 */
export async function run(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "scan", message: "Looking for other installed apps" },
    { id: "apply", message: "Restarting Gatus to apply the change" },
  ]);

  const data = dataMount(ctx.mounts);
  if (!data) ctx.fail("HexOS couldn't find Gatus's data folder");

  const detectedPath = `${data.localPath}/config.d/hexos-detected.yaml`;
  const existingDetected = existsSync(detectedPath) ? readFileSync(detectedPath, "utf-8") : "";
  const previous = parsePreviousEndpoints(existingDetected);

  // Gatus is itself a candidate now that other apps can detect it too, but it has no business
  // monitoring its own health through its own dashboard - skip whichever catalog id this run is.
  const selfId = ctx.catalogAppId ?? ctx.resourceId;
  const preferAnywhere = readPreferAnywhere(ctx);

  const found: { id: string; name: string; url: string }[] = [];
  for (const [id, name] of CANDIDATES) {
    if (id === selfId) continue;
    const url = await ctx.getInstalledAppUrl(id).catch(() => null);
    if (!url) continue;
    const tcp = TCP_CANDIDATES.has(id);
    const resolved = tcp ? url : ((preferAnywhere ? await anywhereUrl(ctx, id) : undefined) ?? (await resolveScheme(url)));
    found.push({ id, name, url: resolved });
  }

  // Confirmed against a live instance: stopping an app makes getInstalledAppUrl start answering
  // null for it, indistinguishable from never having been installed, so a naive re-run would
  // silently drop its endpoint from Gatus the moment it happens to be stopped - defeating the
  // whole point of monitoring it. An id not found this run but present in the last write keeps
  // its last-known endpoint, so it keeps showing as down (its [CONNECTED] condition fails rather
  // than the endpoint vanishing); a currently reachable id's fresh URL always wins over its own
  // stale entry.
  const foundIds = new Set(found.map((a) => a.id));
  const stale = [...previous.entries()]
    .filter(([id]) => !foundIds.has(id) && id !== selfId && CANDIDATE_NAMES.has(id))
    .map(([id, url]) => ({ id, name: CANDIDATE_NAMES.get(id)!, url }));
  const all = [...found, ...stale];

  if (all.length === 0) {
    await ctx.skipCheckpoint("scan", "No other apps found yet to monitor");
    await ctx.skipCheckpoint("apply", "Nothing to apply");
    return;
  }

  const endpoints = all
    .map((app) => {
      const tcp = TCP_CANDIDATES.has(app.id);
      const url = tcp ? `tcp://${new URL(app.url).host}` : app.url;
      // Confirmed against a live instance: a stopped app's port fails fast with "connection
      // refused", and Gatus's [RESPONSE_TIME] condition alone is satisfied by a fast failure
      // just as much as a fast success - without [CONNECTED] == true too, a down app was still
      // reported healthy. [STATUS] < 500 lets a redirect or an auth-required response still
      // count as up - only a server error or a failed connection counts as down.
      const conditions = tcp
        ? ["[CONNECTED] == true"]
        : ["[CONNECTED] == true", "[STATUS] < 500", "[RESPONSE_TIME] < 10000"];
      const client: string[] = [];
      // Confirmed against a live instance: an app can redirect its own HTTP port straight to
      // "https://" on that same port (Nextcloud does this depending on how it was reached before),
      // which this hook has no TLS listener for - follow it and the check fails on a protocol
      // mismatch even though the app itself answered just fine. Stop at the redirect itself instead.
      if (!tcp) client.push("      ignore-redirect: true");
      // Confirmed against a live instance: several apps in this catalog serve HTTPS on their
      // own LAN address with a self-signed, IP-only certificate, which Gatus's default TLS
      // verification rejects outright (x509: ... doesn't contain any IP SANs) even though the
      // app itself is perfectly healthy - skip verification rather than report it as down.
      if (!tcp && url.startsWith("https://")) client.push("      insecure: true");
      const clientBlock = client.length ? `    client:\n${client.join("\n")}\n` : "";
      return (
        `  # hexos:id=${app.id}\n` +
        `  - name: ${quote(app.name)}\n` +
        `    group: ${quote(CATEGORY[app.id] ?? DEFAULT_CATEGORY)}\n` +
        `    url: ${quote(url)}\n` +
        clientBlock +
        `    conditions:\n` +
        conditions.map((c) => `      - ${quote(c)}\n`).join("")
      );
    })
    .join("");

  const yaml =
    '# Written by HexOS\'s "Detect installed apps" hook. Edit or delete this file freely --\n' +
    "# re-running the hook from this app's card keeps whatever it can't currently reach as-is,\n" +
    "# and refreshes or adds the rest.\n" +
    "endpoints:\n" +
    endpoints;

  mkdirSync(`${data.localPath}/config.d`, { recursive: true, mode: 0o750 });
  stripChartDummyEndpoint(`${data.localPath}/config.d`);
  writeFileSync(`${data.localPath}/config.d/hexos-detected.yaml`, yaml, { mode: 0o640 });

  const names = found.map((a) => a.name).join(", ");
  ctx.log(`Added ${found.length} detected app(s) to Gatus: ${names}`);
  if (stale.length > 0) {
    ctx.log(`Kept ${stale.length} previously-detected app(s) that aren't reachable right now: ${stale.map((a) => a.name).join(", ")}`);
  }
  await ctx.emitCheckpoint("scan", `Found and added ${found.length} app(s): ${names}`);

  if (!ctx.restartApp) ctx.fail("This server's HexOS needs an update before it can restart Gatus to apply this. Try again after it updates.");
  await ctx.restartApp!();
  await ctx.emitCheckpoint("apply");
}
