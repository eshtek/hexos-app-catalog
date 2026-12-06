// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

import type { ContextMount, HookContext } from "../_lib/hook_context";

/**
 * Apps in this catalog worth checking for and adding to the dashboard automatically.
 * There's no way to list every installed app, only to probe known ids one at a time
 * (ctx.getInstalledAppUrl), so this list has to be maintained by hand as the catalog grows.
 * Kept in sync with gatus/detect_apps.ts, which uses the same candidate list for the same reason.
 */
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
  ["chaptarr", "Chaptarr"],
  ["code-server", "code-server"],
  ["collabora", "Collabora"],
  ["crafty-4", "Crafty 4"],
  ["deluge", "Deluge"],
  ["donetick", "Donetick"],
  ["dozzle", "Dozzle"],
  ["drawio", "Draw.io"],
  ["emby", "Emby"],
  ["eurooffice-document-server", "EuroOffice Document Server"],
  ["excalidraw", "Excalidraw"],
  ["factorio", "Factorio"],
  ["firefly-iii", "Firefly III"],
  ["fladder", "Fladder"],
  ["flaresolverr", "FlareSolverr"],
  ["forgejo", "Forgejo"],
  ["freshrss", "FreshRSS"],
  ["frigate", "Frigate"],
  ["handbrake", "Handbrake"],
  ["hermes-agent", "Hermes"],
  ["home-assistant", "Home Assistant"],
  ["immich", "Immich"],
  ["jellyfin", "Jellyfin"],
  ["jellystat", "Jellystat"],
  ["kavita", "Kavita"],
  ["kodi", "Kodi"],
  ["languagetool", "LanguageTool"],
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
  ["pterodactyl-panel", "Pterodactyl Panel"],
  ["pterodactyl-wings", "Pterodactyl Wings"],
  ["qbittorrent", "qBittorrent"],
  ["qui", "qui"],
  ["rackula", "Rackula"],
  ["radarr", "Radarr"],
  ["ratelog", "Ratelog"],
  ["ripping-machine", "Automatic Ripping Machine"],
  ["romm", "RomM"],
  ["rust", "Rust"],
  ["rust-desk", "RustDesk"],
  ["rust-desk-relay", "RustDesk Relay"],
  ["sabnzbd", "SABnzbd"],
  ["satisfactory-server", "Satisfactory Server"],
  ["scrutiny", "Scrutiny"],
  ["scrypted", "Scrypted"],
  ["searxng", "SearXNG"],
  ["seerr", "Seerr"],
  ["snapotter", "SnapOtter"],
  ["sonarr", "Sonarr"],
  ["sparkyfitness", "SparkyFitness"],
  ["sportarr", "Sportarr"],
  ["stardew-valley", "Stardew Valley"],
  ["sure", "Sure"],
  ["swiparr", "Swiparr"],
  ["syncthing", "Syncthing"],
  ["tautulli", "Tautulli"],
  ["terraria", "Terraria"],
  ["terraria-tshock", "Terraria (TShock)"],
  ["the-lounge", "The Lounge"],
  ["tmodloader", "tModLoader"],
  ["trilium-notes", "Trilium Notes"],
  ["unifi-protect-backup", "UniFi Protect Backup"],
  ["uptime-kuma", "Uptime Kuma"],
  ["valheim", "Valheim"],
  ["vaultwarden", "Vaultwarden"],
  ["vikunja", "Vikunja"],
  ["warracker", "Warracker"],
  ["wiki-js", "Wiki.js"],
];

/**
 * These speak a raw protocol over their main port, not HTTP, so Homepage's siteMonitor (an HTTP
 * HEAD/GET check) would misreport a healthy server as down. Unlike Gatus, Homepage has no "raw
 * TCP connect" check to fall back to, so these just get a plain tile with no live status at all,
 * rather than a status that's guaranteed wrong.
 */
const NON_HTTP = new Set([
  "minecraft",
  "minecraft-bedrock",
  "terraria",
  "terraria-tshock",
  "tmodloader",
  "rust-desk",
  "rust-desk-relay",
  "valheim",
  "palworld",
  "factorio",
  "rust",
  "ark-survival-evolved",
  "satisfactory-server",
  "project-zomboid",
]);

/** Best-effort grouping, matching the category style of a typical hand-written services.yaml. */
const CATEGORY: Record<string, string> = {
  "actual-budget": "Productivity",
  "adguard-home": "Networking",
  affine: "Productivity",
  "anything-llm": "AI",
  "ark-survival-evolved": "Games",
  audiobookshelf: "Media",
  authentik: "Documents & Security",
  bazarr: "Media",
  bentopdf: "Productivity",
  bindarr: "Media",
  blinko: "Productivity",
  chaptarr: "Media",
  "code-server": "Development",
  collabora: "Documents & Security",
  "crafty-4": "Games",
  deluge: "Downloads",
  donetick: "Productivity",
  dozzle: "Infrastructure",
  drawio: "Productivity",
  emby: "Media",
  "eurooffice-document-server": "Documents & Security",
  excalidraw: "Productivity",
  factorio: "Games",
  "firefly-iii": "Productivity",
  fladder: "Media",
  flaresolverr: "Downloads",
  forgejo: "Development",
  freshrss: "Productivity",
  frigate: "Documents & Security",
  handbrake: "Media",
  "hermes-agent": "AI",
  "home-assistant": "Home Automation",
  immich: "Media",
  jellyfin: "Media",
  jellystat: "Media",
  kavita: "Media",
  kodi: "Media",
  languagetool: "Productivity",
  lidarr: "Media",
  linkwarden: "Productivity",
  lubelogger: "Productivity",
  maintainerr: "Media",
  mealie: "Media",
  memos: "Productivity",
  minecraft: "Games",
  "minecraft-bedrock": "Games",
  mkvtoolnix: "Media",
  n8n: "Automation",
  navidrome: "Media",
  nevu: "Productivity",
  nextcloud: "Documents & Security",
  "nginx-proxy-manager": "Networking",
  nzbget: "Downloads",
  ollama: "AI",
  "onlyoffice-document-server": "Documents & Security",
  "open-webui": "AI",
  openclaw: "AI",
  opencloud: "Documents & Security",
  opencode: "Development",
  pairdrop: "Productivity",
  palworld: "Games",
  "paperless-ngx": "Documents & Security",
  peanut: "Infrastructure",
  "pelican-panel": "Games",
  "pelican-wings": "Games",
  photostructure: "Media",
  pihole: "Networking",
  planka: "Productivity",
  plex: "Media",
  portracker: "Infrastructure",
  profilarr: "Media",
  "project-zomboid": "Games",
  prowlarr: "Downloads",
  "pterodactyl-panel": "Games",
  "pterodactyl-wings": "Games",
  qbittorrent: "Downloads",
  qui: "Downloads",
  rackula: "Infrastructure",
  radarr: "Media",
  ratelog: "Media",
  "ripping-machine": "Media",
  romm: "Games",
  rust: "Games",
  "rust-desk": "Infrastructure",
  "rust-desk-relay": "Infrastructure",
  sabnzbd: "Downloads",
  "satisfactory-server": "Games",
  scrutiny: "Infrastructure",
  scrypted: "Home Automation",
  searxng: "Productivity",
  seerr: "Media",
  snapotter: "Productivity",
  sonarr: "Media",
  sparkyfitness: "Productivity",
  sportarr: "Media",
  "stardew-valley": "Games",
  sure: "Productivity",
  swiparr: "Media",
  syncthing: "Productivity",
  tautulli: "Media",
  terraria: "Games",
  "terraria-tshock": "Games",
  "the-lounge": "Productivity",
  tmodloader: "Games",
  "trilium-notes": "Productivity",
  "unifi-protect-backup": "Networking",
  "uptime-kuma": "Infrastructure",
  valheim: "Games",
  vaultwarden: "Documents & Security",
  vikunja: "Productivity",
  warracker: "Productivity",
  "wiki-js": "Productivity",
};
const DEFAULT_CATEGORY = "Other";

/** A short, real blurb on what each app actually does, shown as the tile's description. */
const DESCRIPTION: Record<string, string> = {
  "actual-budget": "Zero-based budgeting and personal finance tracker",
  "adguard-home": "Network-wide ad and tracker blocking",
  affine: "Notes, docs and whiteboards in one workspace",
  "anything-llm": "Chat with your own documents using AI",
  "ark-survival-evolved": "Dinosaur survival game server",
  audiobookshelf: "Audiobook and podcast server",
  authentik: "Single sign-on identity provider",
  bazarr: "Finds subtitles for your movies and shows",
  bentopdf: "PDF tools: merge, split, convert and more",
  bindarr: "Tracks your Pokémon TCG card collection",
  blinko: "Quick notes and memos with tags",
  chaptarr: "Finds and organizes books and audiobooks",
  "code-server": "VS Code in your browser",
  collabora: "Edits office documents together in the browser",
  "crafty-4": "Minecraft server control panel",
  deluge: "A lightweight BitTorrent client",
  donetick: "Tracks and rotates shared household chores",
  dozzle: "Live log viewer for your Docker containers",
  drawio: "Draws diagrams and flowcharts",
  emby: "Organizes and streams your media library",
  "eurooffice-document-server": "Edits office documents, a European ONLYOFFICE fork",
  excalidraw: "Hand-drawn style diagrams and sketches",
  factorio: "Factory-building survival game server",
  "firefly-iii": "Personal finance and budget manager",
  fladder: "An alternative web client for Jellyfin",
  flaresolverr: "Gets indexers past Cloudflare for your download apps",
  forgejo: "Self-hosted Git with issues and pull requests",
  freshrss: "Reads and organizes your RSS feeds",
  frigate: "AI-powered security camera recording and detection",
  handbrake: "Converts video between formats",
  "hermes-agent": "An AI assistant that learns from its work",
  "home-assistant": "Controls and automates smart-home devices",
  immich: "Backs up and organizes your photos and videos",
  jellyfin: "Free, open-source media streaming server",
  jellystat: "Watch statistics for your Jellyfin server",
  kavita: "Reads and organizes comics and ebooks",
  kodi: "Media center for movies, TV and music",
  languagetool: "Checks spelling and grammar as you write",
  lidarr: "Finds and organizes your music collection",
  linkwarden: "Saves and organizes bookmarks and web pages",
  lubelogger: "Tracks vehicle maintenance, fuel and service records",
  maintainerr: "Cleans up old, unwatched media automatically",
  mealie: "Stores recipes and plans meals",
  memos: "Quick, lightweight note-taking",
  minecraft: "Minecraft Java Edition server",
  "minecraft-bedrock": "Minecraft Bedrock Edition server",
  mkvtoolnix: "Edits and remuxes MKV video files",
  n8n: "Builds automations between your apps",
  navidrome: "Streams your own music library",
  nevu: "A new look for Plex in your browser",
  nextcloud: "Your own files, calendar and contacts, synced",
  "nginx-proxy-manager": "Reverse proxy with free SSL certificates",
  nzbget: "A lightweight Usenet downloader",
  ollama: "Runs AI models on your own hardware",
  "onlyoffice-document-server": "Edits Word, Excel and PowerPoint files together",
  "open-webui": "A chat interface for your own AI models",
  openclaw: "An AI agent that takes actions from your chat apps",
  opencloud: "Your own files, kept as plain folders",
  opencode: "An AI coding agent for your terminal or browser",
  pairdrop: "Sends files between devices on your network",
  palworld: "Creature-collecting survival game server",
  "paperless-ngx": "Scans, tags and archives your documents",
  peanut: "UPS battery status and monitoring",
  "pelican-panel": "Game server control panel",
  "pelican-wings": "Runs game servers for a Pelican Panel",
  photostructure: "Organizes your photo and video library",
  pihole: "Network-wide ad and tracker blocking",
  planka: "A Trello-style kanban board",
  plex: "Organizes and streams your media library",
  portracker: "Shows which ports each container is using",
  profilarr: "Shares quality profiles across your media managers",
  "project-zomboid": "Zombie survival game server",
  prowlarr: "Manages indexers for your other media managers",
  "pterodactyl-panel": "Game server control panel",
  "pterodactyl-wings": "Runs game servers for a Pterodactyl Panel",
  qbittorrent: "A full-featured BitTorrent client",
  qui: "Manages multiple qBittorrent instances from one interface",
  rackula: "Plans and visualizes your server rack layout",
  radarr: "Finds and organizes your movie collection",
  ratelog: "Rates and tracks the movies and shows you've watched",
  "ripping-machine": "Automatically rips discs inserted into the server",
  romm: "Organizes and plays your retro game ROMs",
  rust: "Survival game server",
  "rust-desk": "Remote desktop access to your devices",
  "rust-desk-relay": "Relays RustDesk connections through your own server",
  sabnzbd: "A full-featured Usenet downloader",
  "satisfactory-server": "Factory-building survival game server",
  scrutiny: "Disk health monitoring via S.M.A.R.T.",
  scrypted: "Bridges your cameras to HomeKit, Google Home and more",
  searxng: "A private, self-hosted search engine",
  seerr: "Lets you request new movies and shows",
  snapotter: "File conversion, compression and OCR toolkit",
  sonarr: "Finds and organizes your TV show collection",
  sparkyfitness: "Tracks fitness, meals and health goals",
  sportarr: "Finds and organizes sports replays and highlights",
  "stardew-valley": "Farming and life-sim game server",
  sure: "Personal finance and net worth tracker",
  swiparr: "Swipe to pick what to watch, solo or with friends",
  syncthing: "Syncs files between your devices directly",
  tautulli: "Watch statistics for your Plex server",
  terraria: "2D sandbox survival game server",
  "terraria-tshock": "Terraria server with admin and plugin support",
  "the-lounge": "An always-on IRC client you reach from a browser",
  tmodloader: "Terraria server with mod support",
  "trilium-notes": "A hierarchical note-taking app",
  "unifi-protect-backup": "Backs up footage from a UniFi Protect system",
  "uptime-kuma": "Uptime and status checks for your other apps",
  valheim: "Viking survival game server",
  vaultwarden: "Stores and syncs your passwords, Bitwarden-compatible",
  vikunja: "A to-do list and task manager",
  warracker: "Tracks warranties and receipts for your belongings",
  "wiki-js": "A wiki for your own documentation",
};
const DEFAULT_DESCRIPTION = "Detected on this server";

interface WidgetSpec {
  /** Homepage's "type:" slug for this app's native widget, confirmed against its own docs. */
  type: string;
  /** Extra "widget:" lines beyond "type" and "url" - the credential fields this widget needs. */
  lines: string[];
}

/**
 * Apps with a confirmed native Homepage widget (gethomepage.dev/widgets/services/*), checked one
 * by one against the real docs rather than guessed. Every one of these gets its widget block
 * written out commented, as a fill-in-your-own-key template - HexOS has no credential for any of
 * them. Authentik is the sole exception: its hook_context cross-app read gets a real, working,
 * non-expiring token the exact same way authentik/widget_status.ts already does, so its widget is
 * written in live. (Immich also has a HexOS-minted key, but it's scoped to adminConfig.read/update
 * for the Connect to Authentik action, not the server.statistics permission Homepage's immich
 * widget needs - using it here would just fail, so Immich gets a commented template like the rest.)
 */
const WIDGETS: Record<string, WidgetSpec> = {
  sonarr: { type: "sonarr", lines: ["key: your-api-key"] },
  radarr: { type: "radarr", lines: ["key: your-api-key"] },
  lidarr: { type: "lidarr", lines: ["key: your-api-key"] },
  prowlarr: { type: "prowlarr", lines: ["key: your-api-key"] },
  bazarr: { type: "bazarr", lines: ["key: your-api-key"] },
  qbittorrent: { type: "qbittorrent", lines: ["username: your-username", "password: your-password"] },
  sabnzbd: { type: "sabnzbd", lines: ["key: your-api-key"] },
  nzbget: { type: "nzbget", lines: ["username: your-control-username", "password: your-control-password"] },
  deluge: { type: "deluge", lines: ["password: your-webui-password"] },
  seerr: { type: "seerr", lines: ["key: your-api-key"] },
  tautulli: { type: "tautulli", lines: ["key: your-api-key"] },
  gotify: { type: "gotify", lines: ["key: your-client-token"] },
  syncthing: { type: "syncthing", lines: ["key: your-api-key"] },
  "paperless-ngx": { type: "paperlessngx", lines: ["key: your-api-token"] },
  nextcloud: { type: "nextcloud", lines: ["key: your-nc-token"] },
  "home-assistant": { type: "homeassistant", lines: ["key: your-long-lived-access-token"] },
  pihole: { type: "pihole", lines: ["version: 6", "key: your-app-password"] },
  "adguard-home": { type: "adguard", lines: ["username: your-username", "password: your-password"] },
  jellyfin: { type: "jellyfin", lines: ["key: your-api-key"] },
  plex: { type: "plex", lines: ["key: your-plex-token"] },
  emby: { type: "emby", lines: ["key: your-api-key"] },
  navidrome: { type: "navidrome", lines: ["user: your-username", "token: md5-of-password-plus-salt", "salt: your-salt"] },
  kavita: { type: "kavita", lines: ["username: your-username", "password: your-password"] },
  audiobookshelf: { type: "audiobookshelf", lines: ["key: your-api-token"] },
  mealie: { type: "mealie", lines: ["key: your-api-token", "version: 2"] },
  tdarr: { type: "tdarr", lines: ["key: your-api-key"] },
  immich: { type: "immich", lines: ["key: your-api-key-with-server-statistics-permission", "version: 2"] },
  authentik: { type: "authentik", lines: ["key: your-api-token", "version: 2"] },
  frigate: { type: "frigate", lines: [] },
  scrutiny: { type: "scrutiny", lines: [] },
  portainer: { type: "portainer", lines: ["key: your-api-key", "env: your-endpoint-id"] },
  jellystat: { type: "jellystat", lines: ["key: your-api-key"] },
  linkwarden: { type: "linkwarden", lines: ["key: your-access-token"] },
  romm: { type: "romm", lines: [] },
  qui: { type: "qui", lines: ["key: your-api-key"] },
  vikunja: { type: "vikunja", lines: ["key: your-api-key"] },
  "firefly-iii": { type: "firefly", lines: ["key: your-personal-access-token"] },
  "trilium-notes": { type: "trilium", lines: ["key: your-etapi-token"] },
  "nginx-proxy-manager": { type: "npm", lines: ["username: your-username", "password: your-password"] },
  watchtower: { type: "watchtower", lines: ["key: your-metrics-token"] },
};

/** Used when the "max_columns" input is missing or not a usable number. */
const DEFAULT_MAX_COLUMNS = 4;

const START_MARKER = '# --- Added by HexOS\'s "Detect installed apps" action - edits between here and the end marker are overwritten each run ---';
const END_MARKER = "# --- end HexOS detected apps ---";

/** Replaces everything between the markers if present, or appends a new marked block if not. */
function spliceBlock(existing: string, block: string): string {
  const startIdx = existing.indexOf(START_MARKER);
  const endIdx = existing.indexOf(END_MARKER);
  if (startIdx !== -1 && endIdx !== -1) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + END_MARKER.length).replace(/^\n/, "");
    return `${before}${block}${after}`;
  }
  const prefix = existing.length > 0 && !existing.endsWith("\n") ? `${existing}\n` : existing;
  return `${prefix}${block}`;
}

/**
 * A fixed-column CSS grid (which is all Homepage's "columns" setting controls) just wraps
 * sequentially - 5 items at a max of 4 become a row of 4 then a lonely row of 1. Dropping to the
 * largest column count that still fits the category into the same number of rows avoids that: 5
 * at a max of 4 becomes 3 columns (3 + 2) instead. Can't always avoid a lonely last row (a
 * category of 13 has no divisor of itself at or under most maxes), but it covers the common case.
 */
function balancedColumns(itemCount: number, max: number): number {
  if (itemCount <= max) return itemCount;
  const rows = Math.ceil(itemCount / max);
  return Math.ceil(itemCount / rows);
}

/** The same content with our own marked block (if any) taken back out, leaving only the owner's own. */
function withoutMarkedBlock(existing: string): string {
  const startIdx = existing.indexOf(START_MARKER);
  const endIdx = existing.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1) return existing;
  const before = existing.slice(0, startIdx);
  const after = existing.slice(endIdx + END_MARKER.length).replace(/^\n/, "");
  return `${before}${after}`;
}

function configMount(mounts: ContextMount[]): ContextMount | undefined {
  return mounts.find((m) => m.containerPath === "/app/config") ?? mounts.find((m) => m.hostPath.endsWith("/homepage/config"));
}

/** A YAML double-quoted scalar escapes the same way a JSON string does. */
function quote(value: string): string {
  return JSON.stringify(value);
}

/** Best-effort guess at the Dashboard Icons slug: most match the catalog id directly. Not every one will. */
function iconFor(id: string): string {
  return `${id}.png`;
}

/** Authentik's non-expiring bootstrap token, read the same way its own dashboard widget does. */
async function authentikToken(ctx: HookContext): Promise<string | undefined> {
  const mounts = await ctx.getInstalledAppMounts("authentik").catch(() => []);
  const certs = mounts.find((m) => m.containerPath === "/certs") ?? mounts.find((m) => m.hostPath.endsWith("/authentik/certs"));
  if (!certs?.localPath) return undefined;
  try {
    const token = readFileSync(`${certs.localPath}/hexos_widget_token`, "utf-8").trim();
    return token.length > 0 ? token : undefined;
  } catch {
    return undefined;
  }
}

function widgetLines(app: { id: string; url: string }, authToken: string | undefined): string {
  const spec = WIDGETS[app.id];
  if (!spec) return "";

  if (app.id === "authentik" && authToken) {
    const lines = [`type: ${spec.type}`, `url: ${quote(app.url)}`, `key: ${quote(authToken)}`, "version: 2"];
    return `\n        widget:\n${lines.map((l) => `          ${l}`).join("\n")}`;
  }

  // Everyone else: a commented fill-in-your-own-key template. HexOS has no credential for these.
  const lines = [`type: ${spec.type}`, `url: ${quote(app.url)}`, ...spec.lines];
  return `\n        # Homepage supports a native widget for this app - uncomment and fill in your own credentials:\n        # widget:\n${lines.map((l) => `        #   ${l}`).join("\n")}`;
}

/**
 * Homepage reads exactly one services.yaml, with no merge/include mechanism and no YAML parser
 * available in this sandboxed script, so this can't safely parse-and-merge arbitrary existing
 * content the way a real YAML library would. Instead it splices a plain marker-delimited block:
 * replaces everything between START_MARKER and END_MARKER if present, or appends a new block if
 * not, so anything the owner wrote outside those markers is never touched.
 */
export async function run(ctx: HookContext) {
  await ctx.registerCheckpoints([{ id: "scan", message: "Looking for other installed apps" }]);

  const config = configMount(ctx.mounts);
  if (!config) ctx.fail("HexOS couldn't find Homepage's config folder");

  const found: { id: string; name: string; url: string }[] = [];
  for (const [id, name] of CANDIDATES) {
    const url = await ctx.getInstalledAppUrl(id).catch(() => null);
    if (url) found.push({ id, name, url });
  }

  if (found.length === 0) {
    await ctx.skipCheckpoint("scan", "No other apps found yet to add");
    return;
  }

  const authToken = found.some((a) => a.id === "authentik") ? await authentikToken(ctx) : undefined;

  const byCategory = new Map<string, typeof found>();
  for (const app of found) {
    const category = CATEGORY[app.id] ?? DEFAULT_CATEGORY;
    const list = byCategory.get(category) ?? [];
    list.push(app);
    byCategory.set(category, list);
  }
  const categories = [...byCategory.keys()].sort((a, b) => a.localeCompare(b));

  const groups = categories
    .map((category) => {
      const services = byCategory
        .get(category)!
        .map((app) => {
          const monitor = NON_HTTP.has(app.id) ? "" : `\n        siteMonitor: ${quote(app.url)}`;
          const widget = widgetLines(app, authToken);
          const description = quote(DESCRIPTION[app.id] ?? DEFAULT_DESCRIPTION);
          return `    - ${quote(app.name)}:\n        href: ${quote(app.url)}\n        icon: ${quote(iconFor(app.id))}\n        description: ${description}${monitor}${widget}\n`;
        })
        .join("");
      return `- ${quote(category)}:\n${services}`;
    })
    .join("");

  const block = `${START_MARKER}\n${groups}${END_MARKER}\n`;

  const path = `${config.localPath}/services.yaml`;
  const existing = existsSync(path) ? readFileSync(path, "utf-8") : "";
  const updated = spliceBlock(existing, block);

  mkdirSync(config.localPath, { recursive: true });
  writeFileSync(path, updated, { mode: 0o640 });

  // Lays each category out as a row of cards rather than Homepage's default square panel, with
  // "columns" (from the max_columns input) capping how many sit side by side before wrapping - the
  // exact pairing gethomepage.dev's own docs show (layout: <group>: style: row, columns: N). This
  // needs its own top-level "layout" key, so if the owner already has one of their own (for other
  // groups, tabs, icons...) this backs off entirely rather than risk a second "layout" key, which
  // YAML doesn't allow two of in one mapping.
  const rawColumns = ctx.getInput<number | string | undefined>("max_columns");
  const parsedColumns = typeof rawColumns === "string" ? Number(rawColumns) : rawColumns;
  const maxColumns = typeof parsedColumns === "number" && Number.isFinite(parsedColumns) && parsedColumns >= 1 ? Math.floor(parsedColumns) : DEFAULT_MAX_COLUMNS;

  const settingsPath = `${config.localPath}/settings.yaml`;
  const existingSettings = existsSync(settingsPath) ? readFileSync(settingsPath, "utf-8") : "";
  const ownSettings = withoutMarkedBlock(existingSettings);
  const updatedSettings = /^layout:/m.test(ownSettings)
    ? ownSettings
    : spliceBlock(
        existingSettings,
        `${START_MARKER}\nlayout:\n${categories
          .map((c) => `  ${quote(c)}:\n    style: row\n    columns: ${balancedColumns(byCategory.get(c)!.length, maxColumns)}`)
          .join("\n")}\n${END_MARKER}\n`,
      );
  if (updatedSettings !== existingSettings) writeFileSync(settingsPath, updatedSettings, { mode: 0o640 });

  const names = found.map((a) => a.name).join(", ");
  ctx.log(`Added ${found.length} detected app(s) to Homepage: ${names}`);
  await ctx.emitCheckpoint("scan", `Found and added ${found.length} app(s): ${names}`);
}
