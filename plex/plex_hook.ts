import type { HookContext, PlexOAuthResult } from "../_lib/hook_context";

/** The most a stream outside the owner's network gets. */
const REMOTE_BITRATE_LIMIT_KBPS = 20_000;

export async function afterInstall(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "plexReady", message: "Starting Plex server" },
    { id: "serverClaimed", message: "Claiming server to Plex account" },
    { id: "prefsSet", message: "Configuring preferences" },
    { id: "signIn", message: "Requiring sign-in on your home network" },
    { id: "lib_movies", message: "Creating library: Movies" },
    { id: "lib_tv", message: "Creating library: TV Shows" },
    { id: "lib_music", message: "Creating library: Music" },
    { id: "lib_photos", message: "Creating library: Photos" },
    { id: "lib_videos", message: "Creating library: Videos" },
  ]);

  const { authToken } = ctx.getInput<PlexOAuthResult>("plex_login");
  if (!authToken) throw new Error("No Plex auth token provided");

  const serverName = getServerName(ctx);

  await ctx.waitForApp("/identity", { headers: { Accept: "application/json" } });
  await ctx.emitCheckpoint("plexReady");

  // Run again from the card or a collection, a server already claimed keeps the name it has
  const claimedBefore = await isServerClaimed(authToken, ctx);
  if (claimedBefore) {
    ctx.log("Server already claimed, skipping.");
  } else {
    await claimServer(authToken, ctx);
  }
  await ctx.emitCheckpoint("serverClaimed");

  await setPreferences(authToken, ctx, claimedBefore ? undefined : serverName);
  await setLanNetworks(authToken, ctx);
  await setRemoteAccessPort(authToken, ctx);
  await ctx.emitCheckpoint("prefsSet");
  // Before the libraries, which can wait on the owner
  await requireSignIn(authToken, ctx);

  await createLibraries(authToken, ctx);

  // Plex uses the GPU by itself on Plex Pass, so this only readies the firmware for the next restart
  await ctx.prepareHardwareVideo?.().catch((error: unknown) => ctx.log(`GPU firmware not set up: ${error}`));
}

function getServerName(ctx: HookContext): string {
  try {
    return ctx.getInput<string>("server_name") || "HexOS Plex";
  } catch {
    return "HexOS Plex";
  }
}

async function isServerClaimed(authToken: string, ctx: HookContext): Promise<boolean> {
  try {
    const resp = await fetch(`${ctx.baseUrl}/myplex/account?X-Plex-Token=${encodeURIComponent(authToken)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) return false;
    const data = (await resp.json()) as { MyPlex?: { username?: string } };
    return !!data.MyPlex?.username;
  } catch {
    return false;
  }
}

async function claimServer(authToken: string, ctx: HookContext) {
  ctx.log("Claiming Plex server...");

  const claimResp = await fetch("https://plex.tv/api/claim/token.json", {
    headers: {
      "X-Plex-Token": authToken,
      "X-Plex-Client-Identifier": "hexos-platform",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!claimResp.ok) throw new Error(`Failed to get claim token: ${claimResp.status}`);
  const claimToken = ((await claimResp.json()) as { token?: string }).token ?? "";
  if (!claimToken) throw new Error("Failed to obtain claim token from plex.tv");

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetch(`${ctx.baseUrl}/myplex/claim?token=${encodeURIComponent(claimToken)}`, {
        method: "POST",
        headers: { "X-Plex-Token": authToken },
        signal: AbortSignal.timeout(15000),
      });
      if (resp.ok) {
        ctx.log("Server claimed successfully.");
        return;
      }
      ctx.log(`Claim attempt ${attempt + 1} returned ${resp.status}`);
    } catch (e) {
      ctx.log(`Claim attempt ${attempt + 1} error: ${e}`);
    }
    await ctx.sleep(5000);
  }

  ctx.log("Claim via /myplex/claim failed, trying preference injection...");
  await fetch(
    `${ctx.baseUrl}/:/prefs?X-Plex-Token=${encodeURIComponent(authToken)}&PlexOnlineToken=${encodeURIComponent(authToken)}`,
    { method: "PUT", signal: AbortSignal.timeout(10000) },
  );
  ctx.log("Fallback claim applied.");
}

export async function setPreferences(authToken: string, ctx: HookContext, serverName: string | undefined) {
  const prefs: Record<string, string | number> = {
    AcceptedEULA: 1,
    PublishServerOnPlexOnlineKey: 1,
    // Only for a server just claimed: a rerun leaves an owner's name and limit as they are
    ...(serverName ? { FriendlyName: serverName, WanPerStreamMaxUploadRate: REMOTE_BITRATE_LIMIT_KBPS } : {}),
    // Plex scans only by hand until these are on, so what Radarr and Sonarr download would never appear
    FSEventLibraryUpdatesEnabled: 1,
    FSEventLibraryPartialScanEnabled: 1,
    ScheduledLibraryUpdatesEnabled: 1,
    ScheduledLibraryUpdateInterval: 43200,
  };

  for (const [key, value] of Object.entries(prefs)) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const resp = await fetch(
          `${ctx.baseUrl}/:/prefs?X-Plex-Token=${encodeURIComponent(authToken)}&${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`,
          { method: "PUT", signal: AbortSignal.timeout(5000) },
        );
        if (resp.ok) {
          ctx.log(`Set preference: ${key}`);
          break;
        }
      } catch {}
      await ctx.sleep(3000);
    }
  }
}

/**
 * Plex runs on its own Docker network, so it counts only that network as local. A TV on the owner's
 * home network would get the remote limit and a transcode. Naming the server's own /24 fixes that,
 * and Docker's gateway stays out, because remote streams through Anywhere arrive from it.
 */
export async function setLanNetworks(authToken: string, ctx: HookContext) {
  const subnet = homeSubnet(ctx.host);
  if (!subnet) return ctx.log("LAN networks not set: the server's address is unknown");
  try {
    const resp = await fetch(`${ctx.baseUrl}/:/prefs?X-Plex-Token=${encodeURIComponent(authToken)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    const settings = ((await resp.json()) as { MediaContainer?: { Setting?: Array<{ id: string; value: unknown }> } })
      .MediaContainer?.Setting;
    const current = settings?.find((setting) => setting.id === "LanNetworksBandwidth");
    if (!current) return ctx.log("LAN networks not set: Plex didn't list the setting");
    if (String(current.value ?? "").trim()) return ctx.log("LAN networks already set, left as they are");
    const set = await fetch(
      `${ctx.baseUrl}/:/prefs?X-Plex-Token=${encodeURIComponent(authToken)}&LanNetworksBandwidth=${encodeURIComponent(subnet)}`,
      { method: "PUT", signal: AbortSignal.timeout(5000) },
    );
    ctx.log(set.ok ? `Set LAN networks: ${subnet}` : `LAN networks not set: Plex answered ${set.status}`);
  } catch (error) {
    ctx.log(`LAN networks not set: ${error}`);
  }
}

/**
 * Behind Docker's network Plex can't map a port on the owner's router, so Remote Access stayed "Not
 * available outside your network" until the owner ticked "Manually specify public port". This ticks
 * it with the port HexOS published, while it's off and Plex isn't on the host network.
 */
export async function setRemoteAccessPort(authToken: string, ctx: HookContext) {
  const port = ctx.port;
  if (!port) return ctx.log("Remote Access port not set: the app's port is unknown");
  try {
    const values = await ctx.getAppValues?.();
    if ((values?.network as { host_network?: unknown } | undefined)?.host_network === true) {
      return ctx.log("Remote Access port not set: Plex is on the host network and maps its own");
    }
    const before = await readPortMapping(authToken, ctx);
    if (!before) return ctx.log("Remote Access port not set: Plex didn't list the setting");
    if (before.manual) return ctx.log("Remote Access port already set, left as it is");
    // Plex can take well over 10 seconds to answer a Remote Access change and applies it anyway, so the read-back counts
    for (let attempt = 0; attempt < 3; attempt++) {
      const set = await fetch(
        `${ctx.baseUrl}/:/prefs?X-Plex-Token=${encodeURIComponent(authToken)}&ManualPortMappingMode=1&ManualPortMappingPort=${port}`,
        { method: "PUT", signal: AbortSignal.timeout(30000) },
      ).catch(() => undefined);
      if (set?.ok) return ctx.log(`Set Remote Access port: ${port}`);
      await ctx.sleep(5000);
      const now = await readPortMapping(authToken, ctx).catch(() => undefined);
      if (now?.manual && now.port === port) return ctx.log(`Set Remote Access port: ${port}`);
    }
    ctx.log("Remote Access port not set: Plex didn't take the change");
  } catch (error) {
    ctx.log(`Remote Access port not set: ${error}`);
  }
}

async function readPortMapping(authToken: string, ctx: HookContext) {
  const resp = await fetch(`${ctx.baseUrl}/:/prefs?X-Plex-Token=${encodeURIComponent(authToken)}`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(10000),
  });
  const settings = ((await resp.json()) as { MediaContainer?: { Setting?: Array<{ id: string; value: unknown }> } })
    .MediaContainer?.Setting;
  const mode = settings?.find((setting) => setting.id === "ManualPortMappingMode");
  if (!mode) return undefined;
  const port = Number(settings?.find((setting) => setting.id === "ManualPortMappingPort")?.value);
  return { manual: [true, 1, "1", "true"].includes(mode.value as never), port };
}

/** What TrueNAS's Plex app puts in `allowed_networks` (chart 1.3.35) when nobody sets it. */
const TRUENAS_ALLOWED_NETWORKS = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];

const OWNERS_LIST = "You chose which networks skip sign-in, so HexOS left them as they are";

/** How often the list in Plex is emptied before the setup gives up on it. */
const SIGN_IN_WRITES = 5;

const allowedInTrueNas = (values: Record<string, unknown>): string[] =>
  (values.plex as { allowed_networks?: string[] } | undefined)?.allowed_networks ?? TRUENAS_ALLOWED_NETWORKS;

const isTrueNasDefault = (networks: readonly string[]): boolean =>
  networks.length === TRUENAS_ALLOWED_NETWORKS.length && TRUENAS_ALLOWED_NETWORKS.every((network) => networks.includes(network));

/**
 * TrueNAS's Plex app tells Plex to skip sign-in for every private address, so any device at home
 * opened the server as its owner. This empties that list on a claimed server. An unclaimed one keeps
 * it, because Plex's setup page refuses another computer without it.
 *
 * The list is in two places. Plex's image writes TrueNAS's value over Plex's own setting whenever a
 * container is made, and skips an empty value. So the value goes first, which restarts Plex, and
 * then the setting Plex kept. Each goes only while it is TrueNAS's default: any other list is the
 * owner's.
 */
export async function requireSignIn(authToken: string, ctx: HookContext) {
  const leave = async (reason: string) => {
    ctx.log(`Sign-in at home not changed: ${reason}`);
    await ctx.skipCheckpoint("signIn", reason);
  };
  try {
    if (!ctx.getAppValues || !ctx.updateAppValues) {
      return await leave("This server's HexOS needs an update before it can require sign-in on your home network");
    }
    if (!(await isClaimed(ctx))) return await leave("Plex isn't linked to a Plex account yet, so its setup page stays open to your home network");

    let networks = allowedInTrueNas(await ctx.getAppValues());
    if (networks.length > 0 && !isTrueNasDefault(networks)) return await leave(OWNERS_LIST);

    if (networks.length > 0) {
      await ctx.updateAppValues((values) => {
        // These values are read again, and the owner can have saved a list since the first read
        networks = allowedInTrueNas(values);
        if (isTrueNasDefault(networks)) values.plex = { ...(values.plex as Record<string, unknown> | undefined), allowed_networks: [] };
      });
      if (networks.length > 0 && !isTrueNasDefault(networks)) return await leave(OWNERS_LIST);
      // Also when the owner emptied it just now: saving that restarts Plex too
      await ctx.waitForApp("/identity", { initialDelayMs: 3000 });
    }

    let inPlex: string[] | undefined;
    for (let attempt = 0; attempt <= SIGN_IN_WRITES; attempt++) {
      if (attempt > 0) await ctx.sleep(3000);
      inPlex = await readAllowedNetworks(authToken, ctx).catch(() => undefined);
      // A list that can't be read may be the owner's, so only one seen to be TrueNAS's is emptied
      if (!inPlex) continue;
      if (inPlex.length === 0) return await ctx.emitCheckpoint("signIn");
      if (!isTrueNasDefault(inPlex)) return await leave(OWNERS_LIST);
      // The last round only reads back what the write before it did
      if (attempt === SIGN_IN_WRITES) break;
      // The value Plex reads back counts: it can apply a change and answer too late
      await fetch(`${ctx.baseUrl}/:/prefs?X-Plex-Token=${encodeURIComponent(authToken)}&allowedNetworks=`, {
        method: "PUT",
        signal: AbortSignal.timeout(10000),
      }).catch(() => undefined);
    }
    await leave(
      inPlex
        ? "Plex still skips sign-in on your home network. Run Pre-configure Plex again"
        : "HexOS couldn't check which networks skip sign-in to Plex. Run Pre-configure Plex again with the account that owns this server",
    );
  } catch (error) {
    ctx.log(`Sign-in at home: ${error}`);
    await leave("HexOS couldn't require sign-in on your home network. Run Pre-configure Plex again");
  }
}

/** Whether Plex itself says it's linked to an account. Anything short of a yes counts as no. */
async function isClaimed(ctx: HookContext): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const identity = await fetch(`${ctx.baseUrl}/identity`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(5000) })
      .then((resp) => resp.json() as Promise<{ MediaContainer?: { claimed?: unknown } }>)
      .catch(() => undefined);
    if ([true, 1, "1"].includes(identity?.MediaContainer?.claimed as never)) return true;
    await ctx.sleep(3000);
  }
  return false;
}

/** The networks Plex lets in without signing in, or undefined when it doesn't say. */
async function readAllowedNetworks(authToken: string, ctx: HookContext): Promise<string[] | undefined> {
  const resp = await fetch(`${ctx.baseUrl}/:/prefs?X-Plex-Token=${encodeURIComponent(authToken)}`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(10000),
  });
  const setting = ((await resp.json()) as { MediaContainer?: { Setting?: Array<{ id: string; value: unknown }> } }).MediaContainer?.Setting?.find(
    ({ id }) => id === "allowedNetworks",
  );
  return setting && String(setting.value ?? "").split(",").map((network) => network.trim()).filter(Boolean);
}

/** The /24 holding a private IPv4 address, or nothing for any other address. */
export function homeSubnet(host: string | undefined): string | undefined {
  const parts = host?.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)?.slice(1).map(Number);
  if (!parts || parts.some((part) => part > 255)) return undefined;
  const [a, b] = parts;
  const isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  return isPrivate ? `${parts.slice(0, 3).join(".")}.0/24` : undefined;
}

async function getExistingLibraryPaths(authToken: string, ctx: HookContext): Promise<Set<string>> {
  try {
    const resp = await fetch(`${ctx.baseUrl}/library/sections?X-Plex-Token=${encodeURIComponent(authToken)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) return new Set();
    const data = (await resp.json()) as { MediaContainer?: { Directory?: Array<{ Location?: Array<{ path?: string }> }> } };
    const paths = new Set<string>();
    for (const dir of data.MediaContainer?.Directory ?? []) {
      for (const loc of dir.Location ?? []) {
        if (loc.path) paths.add(loc.path);
      }
    }
    return paths;
  } catch {
    return new Set();
  }
}

// Plex 1.43.6 dropped the legacy com.plexapp.agents.* agents; Plex Personal Media (tv.plex.agents.none)
// replaces com.plexapp.agents.none and pairs only with the new "Plex Video Files" scanner
const LIBRARIES: Array<{ name: string; type: string; location: string; agent: string; scanner: string; language: string; checkpointId: string }> = [
  { name: "Movies", type: "movie", location: "/movies", agent: "tv.plex.agents.movie", scanner: "Plex Movie", language: "en-US", checkpointId: "lib_movies" },
  { name: "TV Shows", type: "show", location: "/shows", agent: "tv.plex.agents.series", scanner: "Plex TV Series", language: "en-US", checkpointId: "lib_tv" },
  { name: "Music", type: "artist", location: "/music", agent: "tv.plex.agents.music", scanner: "Plex Music", language: "en-US", checkpointId: "lib_music" },
  { name: "Photos", type: "photo", location: "/photos", agent: "tv.plex.agents.none", scanner: "Plex Photo Scanner", language: "xn", checkpointId: "lib_photos" },
  { name: "Videos", type: "movie", location: "/videos", agent: "tv.plex.agents.none", scanner: "Plex Video Files", language: "xn", checkpointId: "lib_videos" },
];

const AUTO_RETRIES = 5;
const AUTO_RETRY_DELAY_MS = 5000;
const LIBRARY_PACE_MS = 5000;

/**
 * Whether the app was given the folder a library reads. HexOS leaves a folder's mount out of the
 * app when its owner turned that location off, and Plex refuses a library at a path it can't see.
 * Mounts that couldn't be read prove nothing, so every library is asked for then.
 */
const hasFolder = (ctx: HookContext, path: string): boolean =>
  ctx.mounts.length === 0 || ctx.mounts.some((mount) => mount.containerPath === path);

async function createLibraries(authToken: string, ctx: HookContext) {
  await waitForLibrarySubsystem(authToken, ctx);
  await ctx.sleep(LIBRARY_PACE_MS);

  const existingPaths = await getExistingLibraryPaths(authToken, ctx);

  for (let i = 0; i < LIBRARIES.length; i++) {
    const lib = LIBRARIES[i];

    if (existingPaths.has(lib.location)) {
      ctx.log(`Library already exists: ${lib.name}`);
      await ctx.emitCheckpoint(lib.checkpointId, `${lib.name} — already exists`);
      if (i < LIBRARIES.length - 1) await ctx.sleep(LIBRARY_PACE_MS);
      continue;
    }

    if (!hasFolder(ctx, lib.location)) {
      ctx.log(`No ${lib.location} folder in the app, so no library is made for it: ${lib.name}`);
      await ctx.skipCheckpoint(lib.checkpointId, `HexOS didn't give Plex a ${lib.name} folder, so it has no library to make`);
      continue;
    }

    let created = false;
    const lastErrors = new Map<string, LibraryError>();

    while (!created) {
      for (let attempt = 0; attempt < AUTO_RETRIES; attempt++) {
        await ctx.updateCheckpointMessage(lib.checkpointId,
          attempt === 0 ? `Creating library: ${lib.name}...` : `Creating library: ${lib.name}... (retry ${attempt}/${AUTO_RETRIES})`);
        created = await tryCreateLibrary(authToken, ctx, lib, lastErrors);
        if (created) break;
        await ctx.sleep(AUTO_RETRY_DELAY_MS);
      }

      if (created) {
        await ctx.emitCheckpoint(lib.checkpointId, `${lib.name} — created`);
      } else {
        const lastErr = lastErrors.get(lib.name);
        await ctx.updateCheckpointMessage(lib.checkpointId, `${lib.name} — failed`);

        const action = await ctx.awaitCheckpointRetry(lib.checkpointId,
          `Failed to create library: ${lib.name}`, [
            { label: "Endpoint", value: `POST ${ctx.baseUrl}/library/sections` },
            ...(lastErr?.status ? [{ label: "Status", value: lastErr.status }] : []),
            ...(lastErr?.body ? [{ label: "Response", value: lastErr.body }] : []),
            { label: "Agent", value: lib.agent },
            { label: "Scanner", value: lib.scanner },
          ]);

        if (action === "skip") {
          await ctx.skipCheckpoint(lib.checkpointId, `${lib.name} — skipped`);
          break;
        }
      }
    }

    await ctx.sleep(LIBRARY_PACE_MS);
  }
}

async function waitForLibrarySubsystem(authToken: string, ctx: HookContext) {
  const maxAttempts = 8;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const resp = await fetch(
        `${ctx.baseUrl}/library/sections?X-Plex-Token=${encodeURIComponent(authToken)}`,
        { method: "POST", signal: AbortSignal.timeout(5000) },
      );
      const body = await resp.text().catch(() => "");
      if (!body.toLowerCase().includes("still starting up")) {
        ctx.log("Library subsystem ready.");
        return;
      }
      ctx.log(`Library subsystem still starting up, waiting... (${i + 1}/${maxAttempts})`);
    } catch (e) {
      ctx.log(`Library subsystem check error: ${e}`);
    }
    await ctx.sleep(5000);
  }
  ctx.log("Library subsystem readiness check exhausted, proceeding anyway.");
}

interface LibraryError {
  status: string;
  body: string;
}

async function tryCreateLibrary(
  authToken: string,
  ctx: HookContext,
  lib: (typeof LIBRARIES)[number],
  lastErrors: Map<string, LibraryError>,
): Promise<boolean> {
  try {
    const params = new URLSearchParams({
      "X-Plex-Token": authToken,
      name: lib.name,
      type: lib.type,
      agent: lib.agent,
      scanner: lib.scanner,
      language: lib.language,
      location: lib.location,
    });
    const resp = await fetch(`${ctx.baseUrl}/library/sections?${params}`, {
      method: "POST",
      signal: AbortSignal.timeout(15000),
    });
    if (resp.ok) {
      ctx.log(`Created library: ${lib.name}`);
      return true;
    }
    const body = await resp.text().catch(() => "");
    ctx.log(`${lib.name}: ${resp.status} ${body.substring(0, 500)}`);
    lastErrors.set(lib.name, { status: `${resp.status} ${resp.statusText}`, body: body.substring(0, 500) });
    return false;
  } catch (e) {
    ctx.log(`${lib.name}: ${e}`);
    lastErrors.set(lib.name, { status: "Network error", body: String(e) });
    return false;
  }
}
