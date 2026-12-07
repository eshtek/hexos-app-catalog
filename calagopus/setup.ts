// Sibling files are type imports only: each script is compiled standalone, so runtime imports of them wouldn't resolve.
import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";

import type { ContextMount, HookContext } from "../_lib/hook_context";

// Calagopus runs as one container that holds both the panel and its own Wings (the image's
// "all-in-one" build), beside Postgres and Valkey. On its first start the panel makes its own node,
// "Integrated Node", and starts Wings with a config it writes from AIO_BASE_WINGS_CONFIGURATION.
//
// setUpCalagopus does what the panel's first-run screen would ask the owner for:
// - makes the owner's administrator from the install's sign-in (`panel-rs users create`);
// - saves the panel's address, turns sign-ups off, and marks the first-run screen done, since the
//   first visitor to that screen would otherwise become its administrator;
// - adds a starter set of games from Pterodactyl's egg repositories, and the whole repository for
//   the rest;
// - gives the integrated node the published file transfer port, a block of game ports and the disk
//   space of its folder;
// - points Wings at its folder in the pool, then restarts the panel so Wings starts there.
//
// The panel's console runs in its container over the Docker socket the HexOS container has. What the
// console has no command for goes into Postgres with psql in the database's container; values from
// the owner never reach SQL, only to the console as arguments, with no shell in between.

const DOCKER_SOCKET = "/var/run/docker.sock";
const PANEL_SERVICE = "panel";
const DB_SERVICE = "postgres";
const DB_USER = "calagopus";
/** The node the all-in-one build makes for itself, under this fixed id (`Node::AIO_NODE_UUID`). */
const AIO_NODE = "7dbbbb63-1734-48c4-e1de-d1a65f62cada";
const PANEL_PORT = 8000;
const SFTP_PORT = 2022;
/** The game ports Wings hands its servers, clear of Pterodactyl's 27100 and Pelican's 27200 blocks. */
export const GAME_PORTS = { start: 27300, end: 27319 };
/** Where the panel's own folder is, inside its container. */
const PANEL_DATA = "/var/lib/calagopus";
const EGGS_FOLDER = "hexos-eggs";
const PANEL_READY_MS = 5 * 60_000;
const EXEC_TIMEOUT_MS = 120_000;
const EGG_FETCH_MS = 30_000;

/** Pinned so a change upstream never changes what an install gets. */
const GAME_EGGS = "https://raw.githubusercontent.com/pterodactyl/game-eggs/e9a5c5d79331ffc3477855c121d2b2ee5db4d10f";
const PANEL_EGGS = "https://raw.githubusercontent.com/pterodactyl/panel/8fd1225e316c52b2b98a8706e3c35b5ecae01925/database/Seeders/eggs";

/** The games most asked for, by nest, as Pelican's and Pterodactyl's setups add them. */
export const STARTER_EGGS: Record<string, string[]> = {
  Minecraft: [
    `${PANEL_EGGS}/minecraft/egg-vanilla-minecraft.json`,
    `${GAME_EGGS}/minecraft/java/paper/egg-paper.json`,
    `${GAME_EGGS}/minecraft/java/fabric/egg-fabric.json`,
    `${GAME_EGGS}/minecraft/java/forge/egg-forge-enhanced.json`,
    `${GAME_EGGS}/minecraft/bedrock/bedrock/egg-vanilla-bedrock.json`,
  ],
  "Steam games": [
    `${GAME_EGGS}/valheim/valheim_vanilla/egg-valheim.json`,
    `${GAME_EGGS}/satisfactory/egg-satisfactory.json`,
    `${GAME_EGGS}/palworld/egg-palworld.json`,
    `${GAME_EGGS}/project_zomboid/egg-project-zomboid.json`,
    `${GAME_EGGS}/ark_survival_evolved/egg-ark--survival-evolved.json`,
    `${PANEL_EGGS}/rust/egg-rust.json`,
    `${GAME_EGGS}/counter_strike/counter_strike_2/egg-counter--strike2.json`,
    `${GAME_EGGS}/gmod/egg-garry-s-mod.json`,
    `${GAME_EGGS}/7_days_to_die/egg-7-days-to-die.json`,
    `${GAME_EGGS}/enshrouded/egg-enshrouded.json`,
    `${GAME_EGGS}/v_rising/v_rising_vanilla/egg-v-rising.json`,
    `${GAME_EGGS}/dont_starve/egg-don-t-starve-together.json`,
    `${GAME_EGGS}/core_keeper/egg-core-keeper.json`,
  ],
  "Other games": [
    `${GAME_EGGS}/terraria/vanilla/egg-terraria-vanilla.json`,
    `${GAME_EGGS}/terraria/tmodloader/egg-t-modloader.json`,
    `${GAME_EGGS}/factorio/factorio/egg-factorio.json`,
  ],
};
const EGG_REPOSITORY = { name: "Pterodactyl game eggs", url: "https://github.com/pterodactyl/game-eggs" };

type Exec = { ok: boolean; output: string };

const docker = (path: string, body?: unknown, timeoutMs = EXEC_TIMEOUT_MS) =>
  fetch(`http://docker${path}`, {
    unix: DOCKER_SOCKET,
    signal: AbortSignal.timeout(timeoutMs),
    ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });

/** One service's container of this app, by compose project (ix-<app>); running only, unless `any`. */
async function containerOf(app: string, service: string, any = false): Promise<string | null> {
  const label = [`com.docker.compose.project=ix-${app}`, `com.docker.compose.service=${service}`];
  const filters = encodeURIComponent(JSON.stringify({ label, ...(any ? {} : { status: ["running"] }) }));
  try {
    const response = await docker(`/containers/json?all=${any}&filters=${filters}`);
    if (!response.ok) return null;
    return ((await response.json()) as Array<{ Id: string }>)[0]?.Id ?? null;
  } catch {
    return null;
  }
}

/**
 * Docker's output for a command run without a terminal: frames of an 8-byte header (stream, three
 * zero bytes, a big-endian length) and that many bytes, stdout and stderr interleaved.
 */
export function demux(bytes: Uint8Array): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  let output = "";
  let at = 0;
  while (at + 8 <= bytes.length) {
    const size = view.getUint32(at + 4);
    output += decoder.decode(bytes.subarray(at + 8, at + 8 + size));
    at += 8 + size;
  }
  return output;
}

// Commands run without a terminal: Docker's has no rows, so psql would page its answer and wait,
// and the panel's console asks for anything optional it's run without, such as a first name
async function exec(container: string, cmd: string[]): Promise<Exec> {
  try {
    const created = await docker(`/containers/${container}/exec`, { Cmd: cmd, AttachStdout: true, AttachStderr: true, Tty: false });
    if (!created.ok) return { ok: false, output: await created.text() };
    const { Id } = (await created.json()) as { Id: string };
    const started = await docker(`/exec/${Id}/start`, { Detach: false, Tty: false });
    const output = demux(new Uint8Array(await started.arrayBuffer())).replaceAll("\r", "");
    const { ExitCode } = (await (await docker(`/exec/${Id}/json`)).json()) as { ExitCode: number };
    return { ok: ExitCode === 0, output };
  } catch (error) {
    return { ok: false, output: error instanceof Error ? error.message : String(error) };
  }
}

/** The last lines of a console run, for a failure the owner can report. Never holds a password. */
const tail = (output: string) => output.trim().split("\n").slice(-3).join(" ").slice(0, 300);

/** Runs SQL in the database's container and reads back the first value of its answer. */
async function sql(db: string, statement: string): Promise<Exec> {
  const result = await exec(db, ["psql", "-U", DB_USER, "-d", DB_USER, "-P", "pager=off", "-v", "ON_ERROR_STOP=1", "-tAc", statement]);
  return { ok: result.ok, output: result.output.trim().split("\n")[0]?.trim() ?? "" };
}

/** An IPv4 address, the only kind HexOS hands a hook as `host`, checked before it goes into SQL. */
export const isIpv4 = (value: string): boolean =>
  /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(value) && value.split(".").every((part) => Number(part) <= 255);

/** The port the app publishes a service's container port on, from its live compose document. */
async function publishedPort(ctx: HookContext, service: string, target: number): Promise<number | null> {
  const values = ctx.getAppValues ? await ctx.getAppValues().catch(() => null) : null;
  const services = (values?.services ?? {}) as Record<string, { ports?: Array<{ target?: unknown; published?: unknown }> }>;
  const published = services[service]?.ports?.find((p) => Number(p.target) === target)?.published;
  return Number.isInteger(Number(published)) && Number(published) > 0 ? Number(published) : null;
}

const mountAt = (ctx: HookContext, containerPath: string): ContextMount | undefined =>
  ctx.mounts.find((m) => m.containerPath === containerPath);

/** Wings' own folder, mounted at its host path because Wings hands that path to Docker for each server. */
const wingsData = (ctx: HookContext): ContextMount | undefined =>
  ctx.mounts.find((m) => m.containerPath === m.hostPath && m.hostPath.endsWith("/calagopus/wings-data"));

/** The Wings settings the panel starts from: every folder Wings uses sits in its folder in the pool. */
export function wingsBaseConfig(dataHostPath: string): Record<string, unknown> {
  return {
    system: {
      root_directory: dataHostPath,
      log_directory: `${dataHostPath}/logs`,
    },
  };
}

/** Whether the Wings config already points Wings at its folder in the pool. */
export const pointsAt = (config: string, dataHostPath: string): boolean =>
  new RegExp(`root_directory"?:\\s*["']?${dataHostPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']?\\s*(,|$)`, "m").test(config);

/** The panel's and the database's containers once the panel has made its node. */
async function readyPanel(ctx: HookContext): Promise<{ panel: string; db: string }> {
  const deadline = Date.now() + PANEL_READY_MS;
  let found = false;
  while (Date.now() < deadline) {
    const panel = await containerOf(ctx.resourceId, PANEL_SERVICE);
    const db = await containerOf(ctx.resourceId, DB_SERVICE);
    if (panel && db) {
      found = true;
      const node = await sql(db, `SELECT count(*) FROM nodes WHERE uuid = '${AIO_NODE}'`);
      if (node.ok && node.output === "1") return { panel, db };
    }
    await ctx.sleep(5000);
  }
  ctx.fail(
    found
      ? "Calagopus didn't finish starting in time. Try again once its page opens."
      : "Calagopus isn't running. Start it, then try again.",
  );
}

/** The owner's sign-in for this install, else asked for. */
async function signInFor(ctx: HookContext): Promise<{ username: string; password: string; email: string }> {
  let { username, password, email } = ctx.signIn ?? {};
  if (!username || !password) {
    const answers = await ctx
      .askForInputs(
        [
          { type: "question", id: "username", question: { question: "Username", type: "text", key: "username", required: true } },
          { type: "question", id: "email", question: { question: "Email", type: "text", key: "email", required: true } },
          {
            type: "question",
            id: "password",
            question: { question: "Password (at least 8 characters)", type: "password", key: "password", required: true },
          },
        ],
        { title: "Your Calagopus account", description: "You sign in to Calagopus with these." },
      )
      .catch(() => null);
    if (!answers) ctx.fail("Calagopus needs an account to sign in with. Install it again to choose one.");
    username = String(answers.username);
    password = String(answers.password);
    email = String(answers.email);
  }
  return { username, password, email: email || `${username}@hexos.local` };
}

/** Fetches the starter eggs into the panel's folder, one folder per nest. How many it saved. */
async function fetchEggs(folder: string): Promise<Record<string, number>> {
  const saved: Record<string, number> = {};
  for (const [nest, urls] of Object.entries(STARTER_EGGS)) {
    const dir = `${folder}/${nestFolder(nest)}`;
    mkdirSync(dir, { recursive: true });
    saved[nest] = 0;
    for (const url of urls) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(EGG_FETCH_MS) });
        if (!response.ok) continue;
        const text = await response.text();
        JSON.parse(text);
        writeFileSync(`${dir}/${url.split("/").pop()}`, text);
        saved[nest]++;
      } catch {
        // A game that can't be fetched is left for the owner to add from the egg repository
      }
    }
  }
  return saved;
}

export const nestFolder = (nest: string) => nest.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-");

const CHECKPOINTS = [
  { id: "ready", message: "Starting Calagopus" },
  { id: "admin", message: "Creating your account" },
  { id: "settings", message: "Saving its address" },
  { id: "games", message: "Adding games" },
  { id: "node", message: "Setting up game ports" },
  { id: "wings", message: "Setting up Wings" },
];

export async function setUpCalagopus(ctx: HookContext) {
  await ctx.registerCheckpoints(CHECKPOINTS);
  const host = ctx.host;
  if (!host || !isIpv4(host)) ctx.fail("HexOS couldn't read this server's address.");
  const panelData = mountAt(ctx, PANEL_DATA);
  const wingsConfig = mountAt(ctx, "/etc/calagopus-wings");
  const data = wingsData(ctx);
  if (!panelData || !wingsConfig || !data) ctx.fail("HexOS couldn't find Calagopus' folders.");
  const webPort = await publishedPort(ctx, PANEL_SERVICE, PANEL_PORT);
  const sftpPort = await publishedPort(ctx, PANEL_SERVICE, SFTP_PORT);
  if (!webPort || !sftpPort) ctx.fail("HexOS couldn't read the ports Calagopus was given.");

  const { panel, db } = await readyPanel(ctx);
  await ctx.emitCheckpoint("ready", "Calagopus is up", 10);

  const users = await sql(db, "SELECT count(*) FROM users");
  if (!users.ok) ctx.fail(`Calagopus couldn't read its database: ${tail(users.output)}`);
  if (Number(users.output) > 0) {
    await ctx.skipCheckpoint("admin", "Calagopus keeps its accounts from before");
  } else {
    const { username, password, email } = await signInFor(ctx);
    const made = await exec(panel, [
      "panel-rs",
      "users",
      "create",
      `--username=${username}`,
      `--email=${email}`,
      `--password=${password}`,
      "--admin=true",
    ]);
    if (!made.ok) ctx.fail(`Calagopus couldn't create your account: ${tail(made.output)}`);
    await ctx.emitCheckpoint("admin", `Signed in as ${username}`, 30);
  }

  // The first visitor to the first-run screen would become an administrator, so it's marked done
  const url = `http://${host}:${webPort}`;
  const settings = await sql(
    db,
    `INSERT INTO settings (key, value) VALUES ('app::url', '${url}'), ('app::registration_enabled', 'false') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  );
  if (!settings.ok) ctx.fail(`Calagopus couldn't save its address: ${tail(settings.output)}`);
  const finished = await exec(panel, ["panel-rs", "oobe", "finish"]);
  if (!finished.ok) ctx.fail(`Calagopus couldn't finish its setup: ${tail(finished.output)}`);
  await ctx.emitCheckpoint("settings", `Opens at ${url}`, 40);

  // The starter games come from GitHub; a game that can't be fetched or imported is left for the
  // owner to add from the egg repository, and never holds the setup back
  const eggs = `${panelData.localPath}/${EGGS_FOLDER}`;
  let added = 0;
  try {
    const saved = await fetchEggs(eggs);
    for (const nest of Object.keys(STARTER_EGGS)) {
      if (!saved[nest]) continue;
      const has = await sql(db, `SELECT count(*) FROM nests WHERE name = '${nest}'`);
      if (has.output === "0" && !(await exec(panel, ["panel-rs", "nests", "create", `--name=${nest}`, "--author=HexOS"])).ok) continue;
      const imported = await exec(panel, [
        "panel-rs",
        "nests",
        "mass-import",
        `--nest=${nest}`,
        "--ignore-errors",
        `${PANEL_DATA}/${EGGS_FOLDER}/${nestFolder(nest)}`,
      ]);
      added += imported.output.match(/created nest egg|updated nest egg/g)?.length ?? 0;
    }
  } finally {
    rmSync(eggs, { recursive: true, force: true });
  }
  await sql(
    db,
    `INSERT INTO egg_repositories (name, git_repository) VALUES ('${EGG_REPOSITORY.name}', '${EGG_REPOSITORY.url}') ON CONFLICT (name) DO NOTHING`,
  );
  if (added) await ctx.emitCheckpoint("games", `Added ${added} games`, 60);
  else await ctx.skipCheckpoint("games", "Add games from the panel's Egg Repositories page");

  // The panel sized the node from its container's own disk, which is the boot drive
  let diskMb = 0;
  try {
    const fs = statfsSync(data.localPath);
    diskMb = Math.floor((fs.bavail * fs.bsize) / 1024 / 1024);
  } catch {
    // Leaves the node's disk as the panel set it
  }
  const node = await sql(
    db,
    [
      `UPDATE nodes SET sftp_host = '${host}', sftp_port = ${sftpPort}${diskMb > 0 ? `, disk = ${diskMb}` : ""} WHERE uuid = '${AIO_NODE}';`,
      `INSERT INTO node_allocations (node_uuid, ip, ip_alias, port) SELECT '${AIO_NODE}', '0.0.0.0', '${host}', p FROM generate_series(${GAME_PORTS.start}, ${GAME_PORTS.end}) AS p ON CONFLICT DO NOTHING;`,
      `SELECT count(*) FROM node_allocations WHERE node_uuid = '${AIO_NODE}';`,
    ].join(" "),
  );
  if (!node.ok) ctx.fail(`Calagopus couldn't add the game ports: ${tail(node.output)}`);
  await ctx.emitCheckpoint("node", `File transfers use port ${sftpPort}, game ports ${GAME_PORTS.start} to ${GAME_PORTS.end}`, 80);

  // Wings started in its container's own folders; the panel reads this file at each start, keeps
  // these settings and adds the node's id, token and address to them
  const configFile = `${wingsConfig.localPath}/config.yml`;
  if (existsSync(configFile) && pointsAt(readFileSync(configFile, "utf8"), data.hostPath)) {
    await ctx.skipCheckpoint("wings", "Wings keeps its settings from before");
    return;
  }
  // YAML reads JSON as it is
  writeFileSync(configFile, `${JSON.stringify(wingsBaseConfig(data.hostPath), null, 2)}\n`, { mode: 0o600 });
  if (ctx.restartApp) await ctx.restartApp();
  else await docker(`/containers/${panel}/restart`, {});
  await readyPanel(ctx);
  await ctx.emitCheckpoint("wings", "Wings is set up", 100);
}
