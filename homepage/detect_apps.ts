// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

import type { ContextMount, HookContext } from "../_lib/hook_context";

/**
 * Apps in this catalog worth checking for and adding to the dashboard automatically. Generated
 * from _lib/detected_apps_catalog.ts - the single source of truth shared with gatus/detect_apps.ts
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
 * These speak a raw protocol over their main port, not HTTP, so Homepage's siteMonitor (an HTTP
 * HEAD/GET check) would misreport a healthy server as down. Unlike Gatus, Homepage has no "raw
 * TCP connect" check to fall back to, so these just get a plain tile with no live status at all,
 * rather than a status that's guaranteed wrong. Generated from _lib/detected_apps_catalog.ts
 * (every id whose protocol isn't "http") the same way CANDIDATES above is.
 */
// --- generated:non-http:start (from _lib/detected_apps_catalog.ts via `bun _lib/generate_detected_apps.ts` - do not hand-edit) ---
const NON_HTTP = new Set(["ark-survival-evolved", "call-of-duty-4", "conan-exiles", "counter-strike-2", "dont-starve-together", "enshrouded", "factorio", "hytale", "left-4-dead-2", "minecraft", "minecraft-bedrock", "palworld", "project-zomboid", "return-to-moria", "runescape-dragonwilds", "rust", "rust-desk", "rust-desk-relay", "satisfactory-server", "seven-days-to-die", "sons-of-the-forest", "speech-to-text", "subnautica-nitrox", "terraria", "terraria-tshock", "tmodloader", "v-rising", "valheim", "windrose", "wyoming-piper"]);
// --- generated:non-http:end ---

/**
 * Best-effort grouping, matching the category style of a typical hand-written services.yaml.
 * Generated from _lib/detected_apps_catalog.ts the same way CANDIDATES above is.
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

/**
 * A short, real blurb on what each app actually does, shown as the tile's description.
 * Generated from _lib/detected_apps_catalog.ts the same way CANDIDATES above is.
 */
// --- generated:description:start (from _lib/detected_apps_catalog.ts via `bun _lib/generate_detected_apps.ts` - do not hand-edit) ---
const DESCRIPTION: Record<string, string> = {
  "actual-budget": "Zero-based budgeting and personal finance tracker",
  "adguard-home": "Network-wide ad and tracker blocking",
  "affine": "Notes, docs and whiteboards in one workspace",
  "anything-llm": "Chat with your own documents using AI",
  "ark-survival-evolved": "Dinosaur survival game server",
  "audiobookshelf": "Audiobook and podcast server",
  "authentik": "Single sign-on identity provider",
  "bazarr": "Finds subtitles for your movies and shows",
  "bentopdf": "PDF tools: merge, split, convert and more",
  "bindarr": "Tracks your Pokémon TCG card collection",
  "blinko": "Quick notes and memos with tags",
  "borgwarehouse": "Central server for BorgBackup repositories",
  "calagopus": "Game server control panel",
  "call-of-duty-4": "Classic multiplayer shooter server",
  "chaptarr": "Finds and organizes books and audiobooks",
  "code-server": "VS Code in your browser",
  "collabora": "Edits office documents together in the browser",
  "conan-exiles": "Barbarian survival game server",
  "convertx": "File converter for documents, images, audio and video",
  "counter-strike-2": "Competitive team shooter server",
  "crafty-4": "Minecraft server control panel",
  "deluge": "A lightweight BitTorrent client",
  "donetick": "Tracks and rotates shared household chores",
  "dont-starve-together": "Wilderness survival game server",
  "dozzle": "Live log viewer for your Docker containers",
  "drawio": "Draws diagrams and flowcharts",
  "emby": "Organizes and streams your media library",
  "enshrouded": "Voxel-based survival action RPG server",
  "eurooffice-document-server": "Edits office documents, a European ONLYOFFICE fork",
  "excalidraw": "Hand-drawn style diagrams and sketches",
  "factorio": "Factory-building survival game server",
  "firefly-iii": "Personal finance and budget manager",
  "fladder": "An alternative web client for Jellyfin",
  "flaresolverr": "Gets indexers past Cloudflare for your download apps",
  "forgejo": "Self-hosted Git with issues and pull requests",
  "freshrss": "Reads and organizes your RSS feeds",
  "frigate": "AI-powered security camera recording and detection",
  "gatus": "Health-check dashboard and status page for your other apps",
  "handbrake": "Converts video between formats",
  "hermes-agent": "An AI assistant that learns from its work",
  "home-assistant": "Controls and automates smart-home devices",
  "homepage": "A customizable dashboard of links and tiles for your other apps",
  "hytale": "Sandbox adventure and building game server",
  "immich": "Backs up and organizes your photos and videos",
  "jellyfin": "Free, open-source media streaming server",
  "jellystat": "Watch statistics for your Jellyfin server",
  "karakeep": "Bookmarks, notes and images, tagged by your own AI",
  "kavita": "Reads and organizes comics and ebooks",
  "kodi": "Media center for movies, TV and music",
  "languagetool": "Checks spelling and grammar as you write",
  "left-4-dead-2": "Co-op zombie shooter server",
  "lidarr": "Finds and organizes your music collection",
  "linkwarden": "Saves and organizes bookmarks and web pages",
  "lubelogger": "Tracks vehicle maintenance, fuel and service records",
  "maintainerr": "Cleans up old, unwatched media automatically",
  "mealie": "Stores recipes and plans meals",
  "memos": "Quick, lightweight note-taking",
  "minecraft": "Minecraft Java Edition server",
  "minecraft-bedrock": "Minecraft Bedrock Edition server",
  "mkvtoolnix": "Edits and remuxes MKV video files",
  "n8n": "Builds automations between your apps",
  "navidrome": "Streams your own music library",
  "nevu": "A new look for Plex in your browser",
  "nextcloud": "Your own files, calendar and contacts, synced",
  "nginx-proxy-manager": "Reverse proxy with free SSL certificates",
  "ntfy": "Push notifications for your phone and desktop",
  "nzbget": "A lightweight Usenet downloader",
  "ollama": "Runs AI models on your own hardware",
  "onlyoffice-document-server": "Edits Word, Excel and PowerPoint files together",
  "open-webui": "A chat interface for your own AI models",
  "openclaw": "An AI agent that takes actions from your chat apps",
  "opencloud": "Your own files, kept as plain folders",
  "opencode": "An AI coding agent for your terminal or browser",
  "pairdrop": "Sends files between devices on your network",
  "palworld": "Creature-collecting survival game server",
  "paperless-ngx": "Scans, tags and archives your documents",
  "peanut": "UPS battery status and monitoring",
  "pelican": "Game server panel and runner, bundled in one app",
  "pelican-panel": "Game server control panel",
  "pelican-wings": "Runs game servers for a Pelican Panel",
  "photostructure": "Organizes your photo and video library",
  "pihole": "Network-wide ad and tracker blocking",
  "planka": "A Trello-style kanban board",
  "plex": "Organizes and streams your media library",
  "portracker": "Shows which ports each container is using",
  "profilarr": "Shares quality profiles across your media managers",
  "project-zomboid": "Zombie survival game server",
  "prowlarr": "Manages indexers for your other media managers",
  "pterodactyl": "Game server panel and runner, bundled in one app",
  "pterodactyl-panel": "Game server control panel",
  "pterodactyl-wings": "Runs game servers for a Pterodactyl Panel",
  "qbittorrent": "A full-featured BitTorrent client",
  "qui": "Manages multiple qBittorrent instances from one interface",
  "rackula": "Plans and visualizes your server rack layout",
  "radarr": "Finds and organizes your movie collection",
  "ratelog": "Rates and tracks the movies and shows you've watched",
  "return-to-moria": "Dwarven survival crafting game server",
  "ripping-machine": "Automatically rips discs inserted into the server",
  "romm": "Organizes and plays your retro game ROMs",
  "runescape-dragonwilds": "Co-op survival crafting game server",
  "rust": "Survival game server",
  "rust-desk": "Remote desktop access to your devices",
  "rust-desk-relay": "Relays RustDesk connections through your own server",
  "sabnzbd": "A full-featured Usenet downloader",
  "satisfactory-server": "Factory-building survival game server",
  "scrutiny": "Disk health monitoring via S.M.A.R.T.",
  "scrypted": "Bridges your cameras to HomeKit, Google Home and more",
  "searxng": "A private, self-hosted search engine",
  "seerr": "Lets you request new movies and shows",
  "seven-days-to-die": "Open-world zombie survival game server",
  "snapotter": "File conversion, compression and OCR toolkit",
  "sonarr": "Finds and organizes your TV show collection",
  "sons-of-the-forest": "Survival horror game server",
  "sparkyfitness": "Tracks fitness, meals and health goals",
  "speech-to-text": "Lets Home Assistant understand what you say, on the server's processor",
  "sportarr": "Finds and organizes sports replays and highlights",
  "stardew-valley": "Farming and life-sim game server",
  "subnautica-nitrox": "Underwater survival game server, multiplayer mod",
  "sure": "Personal finance and net worth tracker",
  "swiparr": "Swipe to pick what to watch, solo or with friends",
  "syncthing": "Syncs files between your devices directly",
  "tautulli": "Watch statistics for your Plex server",
  "terraria": "2D sandbox survival game server",
  "terraria-tshock": "Terraria server with admin and plugin support",
  "the-lounge": "An always-on IRC client you reach from a browser",
  "tiny-media-manager": "Metadata manager and scraper for your movie and TV library",
  "tmodloader": "Terraria server with mod support",
  "trilium-notes": "A hierarchical note-taking app",
  "unifi-protect-backup": "Backs up footage from a UniFi Protect system",
  "uptime-kuma": "Uptime and status checks for your other apps",
  "v-rising": "Vampire survival game server",
  "valheim": "Viking survival game server",
  "vaultwarden": "Stores and syncs your passwords, Bitwarden-compatible",
  "vikunja": "A to-do list and task manager",
  "warracker": "Tracks warranties and receipts for your belongings",
  "wiki-js": "A wiki for your own documentation",
  "windrose": "Pirate-age survival game server",
  "wyoming-piper": "Gives Home Assistant a voice, on the server's processor",
};
// --- generated:description:end ---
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
  // Not a catalog app - the TrueNAS box Homepage itself runs on, added separately below.
  truenas: { type: "truenas", lines: ["key: your-truenas-api-key", "version: 2"] },
};

/**
 * TrueNAS itself isn't a catalog app - ctx.getInstalledAppUrl can't ever answer for it, so this is
 * built straight from ctx.host rather than through the usual scan, and left out of
 * exportForOtherServers (this server's own LAN address would be meaningless pasted into another
 * one's dashboard). No siteMonitor: unlike every app above, this hasn't been confirmed live against
 * a real TrueNAS GUI's own redirect/TLS behavior, and several apps above needed that worked around
 * (see MONITOR_PATH) before it was safe to check them at all.
 */
const SYSTEM_DESCRIPTION: Record<string, string> = {
  truenas: "The TrueNAS server this runs on",
};
const NO_MONITOR = new Set(["truenas"]);

function truenasEntry(ctx: HookContext): FoundApp | undefined {
  return ctx.host ? { id: "truenas", name: "TrueNAS", url: `http://${ctx.host}` } : undefined;
}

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

/** Just the text between the markers (not including them), or "" when there isn't one yet. */
function markedBlockOnly(existing: string): string {
  const startIdx = existing.indexOf(START_MARKER);
  const endIdx = existing.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1) return "";
  return existing.slice(startIdx + START_MARKER.length, endIdx);
}

/**
 * Homepage's own stock services.yaml ships three placeholder groups ("My First/Second/Third
 * Group") - confirmed byte-identical across two separate fresh installs, written once and never
 * rewritten afterward. Strips exactly that content once real apps are about to be added, the same
 * way the Gatus hook strips its chart's own "dummy" endpoint: an exact match only, so anything the
 * owner edited (even by one character) is left alone - a no-op once it's already gone.
 */
const DEFAULT_SAMPLE_GROUPS =
  "- My First Group:\n" +
  "    - My First Service:\n" +
  "        href: http://localhost/\n" +
  "        description: Homepage is awesome\n" +
  "\n" +
  "- My Second Group:\n" +
  "    - My Second Service:\n" +
  "        href: http://localhost/\n" +
  "        description: Homepage is the best\n" +
  "\n" +
  "- My Third Group:\n" +
  "    - My Third Service:\n" +
  "        href: http://localhost/\n" +
  "        description: Homepage is 😎\n";

function stripDefaultSampleGroups(existing: string): string {
  const idx = existing.indexOf(DEFAULT_SAMPLE_GROUPS);
  if (idx === -1) return existing;
  return existing.slice(0, idx) + existing.slice(idx + DEFAULT_SAMPLE_GROUPS.length);
}

function configMount(mounts: ContextMount[]): ContextMount | undefined {
  return mounts.find((m) => m.containerPath === "/app/config") ?? mounts.find((m) => m.hostPath.endsWith("/homepage/config"));
}

/** A YAML double-quoted scalar escapes the same way a JSON string does. */
function quote(value: string): string {
  return JSON.stringify(value);
}

/**
 * Catalog ids that don't match the homarr-labs/dashboard-icons slug (confirmed live: "ripping-machine"
 * renders no icon there - the repo's own entry for this app is "arm.png").
 */
const ICON_OVERRIDE: Record<string, string> = {
  "ripping-machine": "arm",
};

/** Best-effort guess at the Dashboard Icons slug: most match the catalog id directly. Not every one will. */
function iconFor(id: string): string {
  return `${ICON_OVERRIDE[id] ?? id}.png`;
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

type FoundApp = { id: string; name: string; url: string };

const CANDIDATE_NAMES = new Map(CANDIDATES);

/** A short, non-cryptographic fingerprint of a generated entry's body - see PreviousEntry below. */
function blockHash(body: string): string {
  return createHash("sha256").update(body).digest("hex").slice(0, 12);
}

/**
 * href - for carrying a previously-detected app forward on a run that can't currently reach it
 * (see scanInstalledApps below). hash/body/raw - for telling an untouched entry apart from one the
 * owner customized (uncommented a widget and filled in their own key, added another Homepage
 * option, ...) since this hook last wrote it, so buildServiceGroups can leave that one alone
 * instead of clobbering it on the next re-run. hash is undefined, and body/raw empty, for an entry
 * from before this existed (no "# hexos:id-end=" marker yet) - there's nothing to compare against,
 * so it's always freshly regenerated, the same as it always has been.
 */
interface PreviousEntry {
  href: string;
  hash: string | undefined;
  body: string;
  raw: string;
}

/**
 * Extracts what HexOS previously wrote into a marked block, by the "# hexos:id=X" / "# hexos:id-end=X"
 * comments buildServiceGroups puts around every service entry.
 */
function parsePreviousEntries(blockText: string): Map<string, PreviousEntry> {
  const result = new Map<string, PreviousEntry>();

  const current = /^ {4}# hexos:id=(\S+)(?: hash=(\S+))?\n([\s\S]*?) {4}# hexos:id-end=\1\n/gm;
  for (const m of blockText.matchAll(current)) {
    const hrefMatch = /href: (".*")/.exec(m[3]);
    if (!hrefMatch) continue; // malformed entry from a hand-edit - skip it rather than fail the whole run
    try {
      result.set(m[1], { href: JSON.parse(hrefMatch[1]), hash: m[2], body: m[3], raw: m[0] });
    } catch {
      // malformed href value - skip it rather than fail the whole run
    }
  }

  // An entry written before the id-end marker existed - only its href carries forward.
  const legacy = /# hexos:id=(\S+)[\s\S]*?href: (".*")/g;
  for (const m of blockText.matchAll(legacy)) {
    if (result.has(m[1])) continue;
    try {
      result.set(m[1], { href: JSON.parse(m[2]), hash: undefined, body: "", raw: "" });
    } catch {
      // malformed entry from a hand-edit - skip it rather than fail the whole run
    }
  }

  return result;
}

const INSECURE_TLS = { tls: { rejectUnauthorized: false } } as RequestInit;

/**
 * getInstalledAppUrl's contract always returns "http://" (see its own doc comment), but confirmed
 * live: once an app has an Anywhere relay domain and certificate configured, its published port
 * switches to serving TLS only - a plain HTTP request against it comes back as a protocol-level
 * failure (Vaultwarden: curl got "Received HTTP/0.9 when not allowed"), which Homepage's own
 * siteMonitor then shows as a flatly wrong "down" (HTTP status 500) for an app that's actually
 * healthy. `redirect: "manual"` matters here - Nextcloud's own HTTP port redirects straight to an
 * "https://" URL with no TLS listener there, and following that redirect would make this wrongly
 * swap Nextcloud to https too; a redirect response still counts as "http worked". Tries the url
 * HexOS gave us first, since that's correct for the overwhelming majority of apps - only swaps to
 * https on the same host:port when the plain HTTP request fails outright, and only for that one
 * probe's purpose (deciding href/siteMonitor's scheme), not as a stand-in for actually confirming
 * the app answers anything meaningful - a self-signed relay cert is expected, so TLS errors are
 * ignored the same way arm/configure.ts and collabora/configure.ts already do for their own probes.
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
 * mean "fall back to the local address" to the caller.
 */
async function anywhereUrl(ctx: HookContext, id: string): Promise<string | undefined> {
  const read = await ctx.readRemoteAddresses?.(id).catch(() => undefined);
  const name = read?.names.find((n) => HOSTNAME.test(n));
  return name ? `https://${name}:443` : undefined;
}

/**
 * Shared by both hooks below: probes every known candidate id and groups whatever answers into
 * categories. Confirmed against a live instance: stopping an app makes HexOS's own
 * getInstalledAppUrl start answering null for it (not just "down" - gone, with no URL at all),
 * indistinguishable here from never having been installed. Re-running this hook while an app
 * happens to be stopped would otherwise silently drop its tile from the dashboard. `previous` -
 * what the last run wrote, parsed by parsePreviousEntries - lets an id that's currently
 * unreachable keep its last-known tile instead of disappearing; a currently reachable id's fresh
 * data always wins over its own stale entry.
 */
async function scanInstalledApps(ctx: HookContext, previous: Map<string, PreviousEntry>) {
  // Homepage is itself a candidate now that other apps can detect it too, but it has no business
  // adding its own tile to its own dashboard - skip whichever catalog id this run is.
  const selfId = ctx.catalogAppId ?? ctx.resourceId;
  const preferAnywhere = readPreferAnywhere(ctx);

  const found: FoundApp[] = [];
  for (const [id, name] of CANDIDATES) {
    if (id === selfId) continue;
    const url = await ctx.getInstalledAppUrl(id).catch(() => null);
    if (!url) continue;
    const resolved = (preferAnywhere ? await anywhereUrl(ctx, id) : undefined) ?? (await resolveScheme(url));
    found.push({ id, name, url: resolved });
  }

  const foundIds = new Set(found.map((a) => a.id));
  const stale: FoundApp[] = [];
  for (const [id, entry] of previous) {
    if (foundIds.has(id) || id === selfId) continue;
    const name = CANDIDATE_NAMES.get(id);
    if (!name) continue; // no longer a real candidate id
    stale.push({ id, name, url: entry.href });
  }

  const all = [...found, ...stale];
  if (all.length === 0) return undefined;

  const authToken = all.some((a) => a.id === "authentik") ? await authentikToken(ctx) : undefined;

  const byCategory = new Map<string, FoundApp[]>();
  for (const app of all) {
    const category = CATEGORY[app.id] ?? DEFAULT_CATEGORY;
    const list = byCategory.get(category) ?? [];
    list.push(app);
    byCategory.set(category, list);
  }
  const categories = [...byCategory.keys()].sort((a, b) => a.localeCompare(b));

  return { found, stale, authToken, byCategory, categories };
}

/**
 * siteMonitor is a plain URL with no option to skip TLS verification or stop at a redirect
 * (confirmed against gethomepage.dev's own docs: no such sub-options exist). Confirmed against a
 * live instance: Nextcloud redirects its own HTTP port straight to "https://" on that same port,
 * which has no TLS listener, so following it reports the tile down (HTTP status 500) even though
 * the app itself is healthy. These apps have their own dedicated health-check path that answers
 * 200 directly, with no redirect, so siteMonitor checks that instead - href and the widget still
 * point at the app's real URL, so clicking the tile is unaffected.
 */
const MONITOR_PATH: Record<string, string> = {
  nextcloud: "/status.php",
  // Confirmed against a live instance: Sonarr, Radarr and Prowlarr's own auth middleware answers
  // a bare HEAD request to "/" with 401 (it doesn't exempt HEAD the way it exempts GET), and
  // siteMonitor's own HEAD-first check (gethomepage.dev's own docs) takes that at face value
  // rather than falling back to GET - reporting the tile down even though the app is healthy.
  // Their own /ping answers 200 for both, with no auth required, exactly like /status.php does
  // for Nextcloud above. Lidarr shares the same Servarr codebase and almost certainly the same
  // /ping and HEAD behavior, though it wasn't independently confirmed live the way the other
  // three were.
  sonarr: "/ping",
  radarr: "/ping",
  lidarr: "/ping",
  prowlarr: "/ping",
};

/**
 * The services.yaml group blocks ("- Category:" followed by its apps), shared by both hooks below.
 * `previous` - an id's last-written entry, by parsePreviousEntries - lets a re-run tell its own
 * untouched output apart from an entry the owner customized since (uncommented a widget and filled
 * in their own key, added another Homepage option, ...): an untouched entry's body still hashes to
 * what its own marker recorded, so it's safe to refresh with this run's fresh data; a changed hash
 * means the owner's version wins and this run leaves it exactly as it stands, including the stale
 * hash that keeps it winning on every future run too - confirmed live: without this, the very
 * widget template this hook writes for the owner to fill in was being overwritten the next time it
 * ran, taking their own key with it.
 */
function buildServiceGroups(categories: string[], byCategory: Map<string, FoundApp[]>, authToken: string | undefined, previous: Map<string, PreviousEntry>): string {
  return categories
    .map((category) => {
      const services = byCategory
        .get(category)!
        .map((app) => {
          const prev = previous.get(app.id);
          if (prev?.hash !== undefined && prev.hash !== blockHash(prev.body)) return prev.raw;

          const monitorUrl = app.url + (MONITOR_PATH[app.id] ?? "");
          const monitor = NON_HTTP.has(app.id) || NO_MONITOR.has(app.id) ? "" : `\n        siteMonitor: ${quote(monitorUrl)}`;
          const widget = widgetLines(app, authToken);
          const description = quote(DESCRIPTION[app.id] ?? SYSTEM_DESCRIPTION[app.id] ?? DEFAULT_DESCRIPTION);
          const body = `    - ${quote(app.name)}:\n        href: ${quote(app.url)}\n        icon: ${quote(iconFor(app.id))}\n        description: ${description}${monitor}${widget}\n`;
          return `    # hexos:id=${app.id} hash=${blockHash(body)}\n${body}    # hexos:id-end=${app.id}\n`;
        })
        .join("");
      return `- ${quote(category)}:\n${services}`;
    })
    .join("");
}

/** The settings.yaml layout lines (one "Category: {style: row, columns: N}" per category), shared below. */
function buildLayoutLines(categories: string[], byCategory: Map<string, FoundApp[]>, maxColumns: number, balanceRows: boolean): string {
  return categories
    .map((c) => `  ${quote(c)}:\n    style: row\n    columns: ${balanceRows ? balancedColumns(byCategory.get(c)!.length, maxColumns) : maxColumns}`)
    .join("\n");
}

/** Shifts every non-empty line of a block by extra spaces of indentation - used to nest a block under a parent key. */
function indentBlock(text: string, spaces: number): string {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => (line.length > 0 ? `${pad}${line}` : line))
    .join("\n");
}

/** Reads the "max_columns" input, falling back to the default when it's missing or not a usable number. */
function readMaxColumns(ctx: HookContext): number {
  const rawColumns = ctx.getInput<number | string | undefined>("max_columns");
  const parsedColumns = typeof rawColumns === "string" ? Number(rawColumns) : rawColumns;
  return typeof parsedColumns === "number" && Number.isFinite(parsedColumns) && parsedColumns >= 1 ? Math.floor(parsedColumns) : DEFAULT_MAX_COLUMNS;
}

/** Reads the "balance_rows" input, defaulting to on. */
function readBalanceRows(ctx: HookContext): boolean {
  const rawBalance = ctx.getInput<boolean | string | undefined>("balance_rows");
  return typeof rawBalance === "string" ? rawBalance !== "false" : (rawBalance ?? true);
}

/** Reads the "prefer_anywhere" input, defaulting to off (the local IP address). */
function readPreferAnywhere(ctx: HookContext): boolean {
  const raw = ctx.getInput<boolean | string | undefined>("prefer_anywhere");
  return typeof raw === "string" ? raw === "true" : (raw ?? false);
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

  const path = `${config.localPath}/services.yaml`;
  const rawExisting = existsSync(path) ? readFileSync(path, "utf-8") : "";
  const existing = stripDefaultSampleGroups(rawExisting);
  const previous = parsePreviousEntries(markedBlockOnly(existing));

  const scan = await scanInstalledApps(ctx, previous);
  const truenas = truenasEntry(ctx);
  if (!scan && !truenas) {
    await ctx.skipCheckpoint("scan", "No other apps found yet to add");
    return;
  }
  const { found, stale, authToken } = scan ?? { found: [], stale: [], authToken: undefined };
  const byCategory = new Map(scan?.byCategory ?? []);
  const categories = new Set(scan?.categories ?? []);
  if (truenas) {
    const category = "Infrastructure";
    byCategory.set(category, [...(byCategory.get(category) ?? []), truenas]);
    categories.add(category);
  }
  const sortedCategories = [...categories].sort((a, b) => a.localeCompare(b));

  const groups = buildServiceGroups(sortedCategories, byCategory, authToken, previous);
  const block = `${START_MARKER}\n${groups}${END_MARKER}\n`;
  const updated = spliceBlock(existing, block);

  mkdirSync(config.localPath, { recursive: true });
  writeFileSync(path, updated, { mode: 0o640 });

  // Lays each category out as a row of cards rather than Homepage's default square panel, with
  // "columns" (from the max_columns input) capping how many sit side by side before wrapping - the
  // exact pairing gethomepage.dev's own docs show (layout: <group>: style: row, columns: N). This
  // needs its own top-level "layout" key, so if the owner already has one of their own (for other
  // groups, tabs, icons...) this backs off entirely rather than risk a second "layout" key, which
  // YAML doesn't allow two of in one mapping.
  const maxColumns = readMaxColumns(ctx);
  const balanceRows = readBalanceRows(ctx);

  const settingsPath = `${config.localPath}/settings.yaml`;
  const existingSettings = existsSync(settingsPath) ? readFileSync(settingsPath, "utf-8") : "";
  const ownSettings = withoutMarkedBlock(existingSettings);
  const updatedSettings = /^layout:/m.test(ownSettings)
    ? ownSettings
    : spliceBlock(existingSettings, `${START_MARKER}\nlayout:\n${buildLayoutLines(sortedCategories, byCategory, maxColumns, balanceRows)}\n${END_MARKER}\n`);
  if (updatedSettings !== existingSettings) writeFileSync(settingsPath, updatedSettings, { mode: 0o640 });

  const allFound = truenas ? [...found, truenas] : found;
  const names = allFound.map((a) => a.name).join(", ");
  ctx.log(`Added ${allFound.length} detected app(s) to Homepage: ${names}`);
  if (stale.length > 0) {
    ctx.log(`Kept ${stale.length} previously-detected app(s) that aren't reachable right now: ${stale.map((a) => a.name).join(", ")}`);
  }
  await ctx.emitCheckpoint("scan", `Found and added ${allFound.length} app(s): ${names}`);
}

const EXPORT_FILE = "export_for_other_servers.yaml";

/**
 * A second server has no way to reach back into this one's HexOS to pull its app list, so this
 * writes a plain file an owner can open (e.g. through this app's own config share) and copy by
 * hand into another HexOS server's services.yaml and settings.yaml. Everything is nested one level
 * deeper, under a group named for this server (Homepage's services.yaml and layout block both
 * support nested groups - gethomepage.dev/configs/services/#nested-groups), so pasting it in can't
 * collide with that other server's own categories. Always overwrites the file wholesale - unlike
 * services.yaml/settings.yaml, nothing else ever writes to it, so there's no owner content to
 * preserve around a marked block.
 */
export async function exportForOtherServers(ctx: HookContext) {
  await ctx.registerCheckpoints([{ id: "export", message: "Collecting this server's apps to export" }]);

  const config = configMount(ctx.mounts);
  if (!config) ctx.fail("HexOS couldn't find Homepage's config folder");

  const scan = await scanInstalledApps(ctx, new Map());
  if (!scan) {
    await ctx.skipCheckpoint("export", "No other apps found yet to export");
    return;
  }
  const { found, authToken, byCategory, categories } = scan;

  const rawName = ctx.getInput<string | undefined>("server_name");
  const serverName = typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : "This server";

  const maxColumns = readMaxColumns(ctx);
  const balanceRows = readBalanceRows(ctx);

  // Always overwritten wholesale (see below) - there's nothing previously written in this file to
  // compare against, so every entry here is always freshly generated.
  const nestedServices = `- ${quote(serverName)}:\n${indentBlock(buildServiceGroups(categories, byCategory, authToken, new Map()), 4)}`;
  const nestedLayout = `layout:\n  ${quote(serverName)}:\n${indentBlock(buildLayoutLines(categories, byCategory, maxColumns, balanceRows), 2)}`;

  const contents = [
    `# Copy the services.yaml section below into another HexOS server's own Homepage services.yaml,`,
    `# and the settings.yaml section into its settings.yaml - anywhere at the top level works, inside`,
    `# or outside that server's own HexOS-marked block. Everything here nests under "${serverName}"`,
    `# so it won't collide with that server's own categories.`,
    `# Regenerating this file (re-running this action) always overwrites it completely.`,
    ``,
    `# --- services.yaml ---`,
    nestedServices,
    ``,
    `# --- settings.yaml ---`,
    nestedLayout,
    ``,
  ].join("\n");

  mkdirSync(config.localPath, { recursive: true });
  writeFileSync(`${config.localPath}/${EXPORT_FILE}`, contents, { mode: 0o640 });

  const names = found.map((a) => a.name).join(", ");
  ctx.log(`Exported ${found.length} detected app(s) under "${serverName}" to ${EXPORT_FILE}: ${names}`);
  await ctx.emitCheckpoint("export", `Wrote ${found.length} app(s) to ${EXPORT_FILE}, nested under "${serverName}"`);
}
