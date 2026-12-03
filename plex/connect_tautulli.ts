// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { readdirSync, readFileSync } from "node:fs";

import type { ContextMount, HookContext } from "../_lib/hook_context";

const PREFS_RELATIVE = "/Library/Application Support/Plex Media Server/Preferences.xml";

/** Plex's config folder. The chart fixes its container path, so it is matched by host path. */
function plexConfig(mounts: ContextMount[]): ContextMount | undefined {
  return mounts.find((m) => m.containerPath === "/config") ?? mounts.find((m) => m.hostPath.endsWith("/plex/config"));
}

function readPlex(config: ContextMount): { token: string; machineId: string; name?: string } | undefined {
  try {
    const xml = readFileSync(config.localPath + PREFS_RELATIVE, "utf-8");
    const token = xml.match(/PlexOnlineToken="([^"]+)"/)?.[1];
    const machineId = xml.match(/ProcessedMachineIdentifier="([^"]+)"/)?.[1];
    if (!token || !machineId) return undefined;
    return { token, machineId, name: xml.match(/FriendlyName="([^"]+)"/)?.[1] };
  } catch {
    return undefined;
  }
}

/** Tautulli's config folder, from its own mounts wherever it is installed. */
function tautulliConfig(mounts: ContextMount[]): ContextMount | undefined {
  return mounts.find((m) => m.containerPath === "/config") ?? mounts.find((m) => m.hostPath.endsWith("/tautulli/config"));
}

/** Tautulli's config.ini as key/value pairs. */
function readTautulliIni(tautulli: ContextMount): Map<string, string> | undefined {
  try {
    const ini = readFileSync(`${tautulli.localPath}/config.ini`, "utf-8");
    const settings = new Map<string, string>();
    for (const line of ini.split("\n")) {
      const match = line.match(/^(\w+)\s*=\s*(.*)$/);
      if (match) settings.set(match[1], match[2].trim().replace(/^"(.*)"$/, "$1"));
    }
    return settings;
  } catch {
    return undefined;
  }
}

/** Tautulli writes its config.ini at its first start, a little after its container is up. */
async function waitForTautulliIni(ctx: HookContext, tautulli: ContextMount): Promise<Map<string, string> | undefined> {
  for (let attempt = 0; attempt < 24; attempt++) {
    const ini = readTautulliIni(tautulli);
    if (ini?.get("api_key")) return ini;
    await ctx.sleep(5_000);
  }
  return undefined;
}

interface TautulliResponse {
  response?: { result?: string; message?: string; data?: unknown };
}

async function tautulliApi(base: string, apiKey: string, cmd: string): Promise<unknown> {
  const response = await fetch(`${base}/api/v2?apikey=${apiKey}&cmd=${cmd}`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) return undefined;
  const body = (await response.json().catch(() => undefined)) as TautulliResponse | undefined;
  return body?.response?.result === "success" ? body.response.data : undefined;
}

/** The Plex server Tautulli reaches with its saved address and token, and whether it is monitoring it. */
async function tautulliView(base: string, apiKey: string): Promise<{ machineId?: string; connected: boolean }> {
  const [identity, status] = await Promise.all([
    tautulliApi(base, apiKey, "get_server_identity").catch(() => undefined),
    tautulliApi(base, apiKey, "server_status").catch(() => undefined),
  ]);
  const server = (Array.isArray(identity) ? identity[0] : identity) as { machine_identifier?: string } | undefined;
  return {
    machineId: server?.machine_identifier || undefined,
    connected: (status as { connected?: boolean } | undefined)?.connected === true,
  };
}

/**
 * The login Tautulli made for itself, while it is still the one in use. Since 2.19 Tautulli gives
 * itself a random password on its first start (and on an upgrade from no password), keeps only its
 * hash, and prints it once to its log for the owner to sign in with.
 */
function generatedLogin(tautulli: ContextMount, ini: Map<string, string>): { username: string; password: string } | undefined {
  const hash = ini.get("http_password");
  if (!hash || ini.get("http_generated_password") !== hash) return undefined;
  const logs = `${tautulli.localPath}/logs`;
  let files: string[];
  try {
    files = readdirSync(logs).filter((f) => /^tautulli\.log(\.\d+)?$/.test(f));
  } catch {
    return undefined;
  }
  // tautulli.log is the newest, then tautulli.log.1 and on, oldest last
  files.sort((a, b) => Number(a.split(".")[2] ?? 0) - Number(b.split(".")[2] ?? 0));
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(`${logs}/${file}`, "utf-8");
    } catch {
      continue;
    }
    const found = [...text.matchAll(/Username: (\S+) +Password: (\S+)/g)].at(-1);
    if (found) return { username: found[1], password: found[2] };
  }
  return undefined;
}

/** Every cookie a response sets, as name=value, over the ones held already. */
function keepCookies(jar: Map<string, string>, response: Response) {
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";")[0];
    const at = pair.indexOf("=");
    if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
}

/**
 * The headers that let HexOS change Tautulli's settings the way its own settings page does. Since
 * 2.19 Tautulli lets an X-Api-Key past its CSRF check only on /api and /auth/signin, so HexOS signs in
 * when Tautulli has a login, opens the settings page for its session and the CSRF token in it, and
 * sends both. An older Tautulli without the token still takes the X-Api-Key.
 */
async function settingsHeaders(
  ctx: HookContext,
  base: string,
  apiKey: string,
  login: { username: string; password: string } | undefined,
): Promise<Record<string, string>> {
  const signInMessage = "Tautulli asked HexOS to sign in. Add this Plex server in Tautulli's own settings.";
  const jar = new Map<string, string>();
  if (login) {
    const signedIn = await fetch(`${base}/auth/signin`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Api-Key": apiKey },
      body: new URLSearchParams({ username: login.username, password: login.password, remember_me: "0", admin_login: "1" }),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (!signedIn.ok) ctx.fail(signInMessage, [{ label: "Status", value: String(signedIn.status) }]);
    keepCookies(jar, signedIn);
  }
  const cookie = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
  const page = await fetch(`${base}/settings`, {
    headers: jar.size ? { Cookie: cookie() } : {},
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (page.status >= 300 && page.status < 400) ctx.fail(signInMessage);
  if (!page.ok) ctx.fail("HexOS couldn't open Tautulli's settings", [{ label: "Status", value: String(page.status) }]);
  keepCookies(jar, page);
  const csrf = (await page.text()).match(/<meta name="csrf-token" content="([^"]*)"/)?.[1];
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", "X-Api-Key": apiKey };
  if (jar.size) headers.Cookie = cookie();
  if (csrf) headers["X-CSRF-Token"] = csrf;
  return headers;
}

/**
 * The Plex server that answers at an address now, by its machine identifier, or undefined when nothing
 * does. Plex answers `/identity` without a sign-in.
 */
async function identityAt(ip: string, port: number, useSsl: boolean): Promise<string | undefined> {
  // Only the server's public identifier is read, so a certificate made for another name (a Plex
  // reached by its IP over TLS) doesn't count as no answer; nothing is sent
  const init = { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(10_000), tls: { rejectUnauthorized: false } };
  const response = await fetch(`${useSsl ? "https" : "http"}://${ip}:${port}/identity`, init as RequestInit).catch(() => undefined);
  if (!response?.ok) return undefined;
  const body = (await response.json().catch(() => undefined)) as { MediaContainer?: { machineIdentifier?: string } } | undefined;
  return body?.MediaContainer?.machineIdentifier || undefined;
}

/**
 * Whether the owner wants Tautulli moved off a server that no longer answers. Nothing proves that
 * server is gone for good (it may be another computer that's switched off), so the owner decides.
 * False when they say no, skip the question, or the box can't ask.
 */
async function ownerSwitches(ctx: HookContext, watched: string): Promise<boolean> {
  if (typeof ctx.askForInputs !== "function") return false;
  const answers = await ctx
    .askForInputs(
      [
        {
          type: "question",
          id: "switch",
          question: {
            question: "Switch Tautulli to this Plex server",
            description: "Tautulli keeps the history it has, and adds this server's plays to it.",
            type: "boolean",
            key: "switch",
            required: true,
          },
        },
      ],
      { title: "Switch Tautulli's Plex server", description: `Tautulli watches ${watched}, which isn't answering.` },
    )
    .catch((error: unknown) => {
      if (error instanceof Error && error.name === "HookInputsUnanswered") return undefined;
      throw error;
    });
  return answers?.switch === true;
}

/**
 * How long a run may take before it must stop to say what it found: the hook's timeout in plex.json
 * (300 seconds) less time for the last check and its message. The platform stops that timeout while
 * the owner is asked something, so the time spent asking is added back.
 */
const RUN_BUDGET_MS = 275_000;

export async function run(ctx: HookContext) {
  let deadline = Date.now() + RUN_BUDGET_MS;
  await ctx.registerCheckpoints([
    { id: "locate", message: "Finding Tautulli" },
    { id: "credentials", message: "Reading Plex and Tautulli settings" },
    { id: "configure", message: "Pointing Tautulli at this Plex server" },
    { id: "verify", message: "Checking Tautulli can see Plex" },
  ]);

  const base = await ctx.getInstalledAppUrl("tautulli");
  if (!base) ctx.fail("Tautulli isn't installed, or HexOS can't find its port");
  if (!ctx.host || !ctx.port) ctx.fail("HexOS couldn't find this Plex server's address");
  await ctx.emitCheckpoint("locate");

  const config = plexConfig(ctx.mounts);
  const plex = config && readPlex(config);
  // The owner skipped Plex's sign-in, so trying again can't help
  if (!plex) {
    const message = "Plex isn't signed in yet. Run Pre-configure Plex, then connect Tautulli from Plex's Connections tab.";
    if (ctx.skip) ctx.skip(message);
    ctx.fail(message);
  }
  const tautulli = tautulliConfig(await ctx.getInstalledAppMounts("tautulli"));
  if (!tautulli) ctx.fail("HexOS couldn't find Tautulli's settings folder");
  const ini = await waitForTautulliIni(ctx, tautulli);
  const apiKey = ini?.get("api_key");
  if (!ini || !apiKey) ctx.fail("HexOS couldn't read Tautulli's settings yet. Try again once it has started.");
  // A login the owner chose is theirs to give, so HexOS only signs in with the one Tautulli made
  const login = generatedLogin(tautulli, ini);
  if (ini.get("http_password") && (!login || ini.get("http_basic_auth") === "1")) {
    ctx.fail("Tautulli has a sign-in set, so HexOS can't change its settings. Add this Plex server in Tautulli's own settings.");
  }
  await ctx.emitCheckpoint("credentials");

  // Plex answers Tautulli on the LAN without a token, so a server Tautulli can see is not proof it
  // has one. Without it Tautulli can't read Plex's users, and it never stops opening another
  // websocket every 30 seconds, each of which then logs every play again.
  const before = await tautulliView(base, apiKey);
  if (before.machineId === plex.machineId && before.connected && ini.get("pms_token") === plex.token) {
    await ctx.skipCheckpoint("configure", "Tautulli already watches this Plex server");
    await ctx.emitCheckpoint("verify");
    return;
  }

  // Tautulli keeps one Plex server, and its history doesn't say which server a play came from, so a
  // second server's plays would mix into the first's. It's left alone while its server still answers
  // as another server. It moves to this one when it has no server yet, when its server is this one at
  // an address that no longer reaches it (the box's address or Plex's port changed), when its address
  // now answers as this server or is this box with nothing answering there (Plex was reinstalled,
  // which gives it a new identifier), or when its server doesn't answer at all and the owner says so.
  const watched = {
    id: ini.get("pms_identifier") || undefined,
    ip: ini.get("pms_ip") || undefined,
    port: Number(ini.get("pms_port")) || 32400,
    ssl: ini.get("pms_ssl") === "1",
    name: ini.get("pms_name") || undefined,
  };
  if (watched.id && watched.id !== plex.machineId) {
    // Asked both ways: the address Tautulli's settings name, and the server Tautulli itself reaches
    const probed = watched.ip ? await identityAt(watched.ip, watched.port, watched.ssl) : undefined;
    const answering = [probed, before.machineId].filter((id): id is string => !!id);
    const address = `${watched.ip}:${watched.port}`;
    // Switching servers is the owner's to do in Tautulli, so trying again can't help
    const message =
      `Tautulli already watches another Plex server${watched.name ? `, ${watched.name}` : ""}. ` +
      "Change it in Tautulli's own settings, then run Connect to Tautulli from Plex.";
    const context = [{ label: "Tautulli watches", value: watched.name ? `${watched.name} at ${address}` : address }];
    let moves = answering.length > 0 ? answering.every((id) => id === plex.machineId) : watched.ip === ctx.host;
    if (!moves && answering.length === 0) {
      const asking = Date.now();
      moves = await ownerSwitches(ctx, context[0].value);
      deadline += Date.now() - asking;
    }
    if (!moves) {
      if (ctx.skip) ctx.skip(message, context);
      ctx.fail(message, context);
    }
  }

  // The settings form leaves the Plex token alone, so it goes first, the way Tautulli's setup
  // wizard sends it after a Plex sign-in
  const headers = await settingsHeaders(ctx, base, apiKey, login);
  const saved = await fetch(`${base}/save_pms_token`, {
    method: "POST",
    headers,
    body: new URLSearchParams({ token: plex.token }),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (saved.status >= 300 && saved.status < 400) {
    ctx.fail("Tautulli asked HexOS to sign in. Add this Plex server in Tautulli's own settings.");
  }
  if (!saved.ok) {
    ctx.fail("Tautulli didn't accept the Plex sign-in", [{ label: "Status", value: String(saved.status) }]);
  }

  // configUpdate is the handler behind Tautulli's settings page, and a checkbox setting missing
  // from its form is saved as off. Every setting that is on now is sent back on, or the API this
  // connection and the Tautulli widgets read through would be switched off with the rest.
  const form = new URLSearchParams();
  for (const [key, value] of ini) {
    if (value === "1") form.set(key, "1");
  }
  form.set("pms_ip", ctx.host);
  form.set("pms_port", String(ctx.port));
  form.set("pms_identifier", plex.machineId);
  form.set("pms_ssl", "0");
  form.set("pms_is_remote", "0");
  if (plex.name) form.set("pms_name", plex.name);
  // A fresh Tautulli takes the setup wizard's path, which finishes setup and starts monitoring.
  // One that was set up before only needs to hear that its server changed.
  const firstRun = ini.get("first_run_complete") !== "1";
  form.set(firstRun ? "first_run" : "server_changed", "1");
  // Since 2.19 the wizard's path refuses to finish without a login, so Tautulli keeps the one it made
  if (firstRun && login) {
    form.set("http_username", login.username);
    form.set("http_password", login.password);
  }

  // The wizard's path restarts Tautulli's web server, which can drop the reply. Whether the
  // settings took is what the check below finds out.
  const response = await fetch(`${base}/configUpdate`, {
    method: "POST",
    headers,
    body: form,
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  }).catch((error) => {
    ctx.log(`configUpdate reply lost: ${error}`);
    return undefined;
  });
  if (response && response.status >= 300 && response.status < 400) {
    ctx.fail("Tautulli asked HexOS to sign in. Add this Plex server in Tautulli's own settings.");
  }
  // Tautulli refuses a setting with a 200 whose result is "error"
  const reply = response && (await response.text().catch(() => ""));
  const refused = reply && /"result":\s*"error"/.test(reply);
  if (response && (!response.ok || refused)) {
    ctx.fail("Tautulli didn't accept the Plex server", [
      { label: "Status", value: String(response.status) },
      { label: "Response", value: (reply ?? "").slice(0, 300) },
    ]);
  }
  // A Tautulli that was already watching a server keeps the websockets it opened, and a reconnect
  // can race one of them back to life, so it starts over with the new settings instead.
  // It answers for a few seconds more before it goes down, so the check waits that out.
  if (before.connected) {
    await tautulliApi(base, apiKey, "restart").catch(() => undefined);
    await ctx.sleep(5000);
  }
  await ctx.emitCheckpoint("configure");

  let after = { connected: false } as { machineId?: string; connected: boolean };
  for (let attempt = 0; attempt < 30; attempt++) {
    after = await tautulliView(base, apiKey).catch(() => ({ connected: false }));
    if (after.machineId === plex.machineId && after.connected) break;
    // Another look takes the wait and up to 5 seconds more; without time for it, say what Tautulli sees
    if (Date.now() + 8000 > deadline) break;
    await ctx.sleep(3000);
  }
  const tokenSaved = readTautulliIni(tautulli)?.get("pms_token") === plex.token;
  if (after.machineId !== plex.machineId || !after.connected || !tokenSaved) {
    ctx.fail("Tautulli saved this Plex server but hasn't connected to it", [
      { label: "Plex server", value: plex.machineId },
      { label: "Tautulli sees", value: after.machineId ?? "no server" },
      { label: "Monitoring", value: after.connected ? "yes" : "no" },
      { label: "Plex sign-in saved", value: tokenSaved ? "yes" : "no" },
    ]);
  }
  await ctx.emitCheckpoint("verify");
}
