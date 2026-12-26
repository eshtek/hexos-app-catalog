// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { HookContext } from "../_lib/hook_context";

/**
 * Moves an installed Hermes from its old dashboard, which the vendor is removing, to its Webapp. An
 * app update keeps the app's own TrueNAS settings, so an app installed before the script published
 * the Webapp would stay on the dashboard, and Launch would open nothing once that is gone.
 *
 * An owner who turns the dashboard back on is moved again at the next update.
 *
 * The Webapp takes the dashboard's sign-in. If it can't be turned on or doesn't answer, the dashboard comes
 * back. A note in Hermes's data folder names a switch nobody saw answer, so a run that was cut short is
 * finished by the next one. Without the note, an app on the Webapp is left alone.
 */

const WEBAPP_PORT = 30629;
const PATIENCE_MS = 300_000;

interface Port {
  bind_mode?: string;
  port_number?: number;
  host_ips?: unknown[];
}

interface Ports {
  dashboard_port: Port;
  webapp_port: Port;
}

/** The two ports before the switch and as it set them. */
interface Note {
  before: Ports;
  wrote: Ports;
}

/** Whether the app is still on the dashboard alone, on a chart that has the Webapp, with a sign-in. */
export function wantsWebapp(values: Record<string, unknown>): boolean {
  const network = values.network as Record<string, Port | undefined> | undefined;
  const hermes = values.hermes_agent as { enable_basic_auth?: unknown } | undefined;
  return (
    network?.dashboard_port?.bind_mode === "published" &&
    network.webapp_port !== undefined &&
    !network.webapp_port.bind_mode &&
    hermes?.enable_basic_auth === true
  );
}

export function toWebapp(values: Record<string, unknown>): void {
  if (!wantsWebapp(values)) return;
  const network = values.network as Record<string, Port>;
  const { host_ips } = network.dashboard_port;
  network.webapp_port = { ...network.webapp_port, bind_mode: "published", port_number: WEBAPP_PORT, ...(host_ips ? { host_ips } : {}) };
  network.dashboard_port = { ...network.dashboard_port, bind_mode: "" };
}

const portsOf = (values: Record<string, unknown>): Ports => {
  const { dashboard_port, webapp_port } = values.network as Ports;
  return structuredClone({ dashboard_port, webapp_port });
};

/** TrueNAS drops the addresses of a port that isn't published, so they only count on one that is. */
function samePort(a: Port | undefined, b: Port): boolean {
  if (!a || (a.bind_mode ?? "") !== (b.bind_mode ?? "") || a.port_number !== b.port_number) return false;
  return b.bind_mode !== "published" || JSON.stringify(a.host_ips ?? []) === JSON.stringify(b.host_ips ?? []);
}

/** Whether the app still has the ports the switch gave it, behind its sign-in. */
function untouched(values: Record<string, unknown>, { wrote }: Note): boolean {
  const network = values.network as Partial<Ports> | undefined;
  const hermes = values.hermes_agent as { enable_basic_auth?: unknown } | undefined;
  return (
    samePort(network?.dashboard_port, wrote.dashboard_port) &&
    samePort(network?.webapp_port, wrote.webapp_port) &&
    hermes?.enable_basic_auth === true
  );
}

const isPort = (value: unknown): value is Port => {
  const port = value as Port | null | undefined;
  return (
    typeof port === "object" &&
    port !== null &&
    (!port.bind_mode || port.bind_mode === "published") &&
    Number.isInteger(port.port_number) &&
    port.port_number! >= 1024 &&
    port.port_number! < 65_536 &&
    (port.host_ips === undefined || (Array.isArray(port.host_ips) && port.host_ips.every((ip) => typeof ip === "string")))
  );
};

/** Hermes can write in this folder too, so a note that isn't one this step leaves counts as none. */
function readNote(path: string): Note | null {
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.size > 10_000) return null;
    const note = JSON.parse(readFileSync(path, "utf-8")) as Note;
    const before = portsOf({ network: note.before });
    const wrote = portsOf({ network: note.wrote });
    const ports = [before.dashboard_port, before.webapp_port, wrote.dashboard_port, wrote.webapp_port];
    if (!ports.every(isPort)) return null;
    // Only the switch this step makes: going back must not publish anything else
    const switched = { hermes_agent: { enable_basic_auth: true }, network: structuredClone(before) };
    toWebapp(switched);
    return JSON.stringify(switched.network) === JSON.stringify(wrote) ? { before, wrote } : null;
  } catch {
    return null;
  }
}

/** Written whole through a new file, so a stopped run never leaves half of one and a planted link isn't followed. */
function writeNote(path: string, note: Note): void {
  const temporary = `${path}.tmp`;
  rmSync(temporary, { force: true });
  writeFileSync(temporary, `${JSON.stringify(note, null, 2)}\n`, { flag: "wx" });
  renameSync(temporary, path);
}

/** An address the port is bound to: the server's own unless the owner picked others. */
function boundAddress(hostIps: unknown[] | undefined, host: string | undefined): string | undefined {
  const ips = (hostIps ?? []).filter((ip): ip is string => typeof ip === "string");
  if (ips.length === 0 || ips.some((ip) => ip === "0.0.0.0" || ip === "::" || ip === host)) return host;
  const ip = ips.find((address) => !address.startsWith("127.") && address !== "::1");
  return ip?.includes(":") ? `[${ip}]` : ip;
}

export async function afterUpdate(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "switch", message: "Turning on Hermes's Webapp" },
    { id: "confirm", message: "Checking the Webapp answers" },
  ]);
  const leave = async (why: string) => {
    await ctx.skipCheckpoint("switch", why);
    await ctx.skipCheckpoint("confirm");
  };
  const current = typeof ctx.updateAppValues === "function" ? await ctx.getAppValues?.() : undefined;
  // A folder the chart mounts itself comes without its container path
  const data =
    ctx.mounts.find((mount) => mount.containerPath === "/opt/data") ??
    ctx.mounts.find((mount) => mount.hostPath.endsWith("/hermes-agent/data"));
  if (!current || !data) return leave("Hermes stays on the page it opens now");
  const notePath = `${data.localPath}/.hexos-webapp.json`;
  const forget = () => rmSync(notePath, { force: true });

  let note = readNote(notePath);
  const switching = wantsWebapp(current);
  if (!switching && !(note && untouched(current, note))) {
    // The owner has changed the ports since, or there never was a switch to finish
    if (note) forget();
    return leave("Hermes stays on the page it opens now");
  }
  // HexOS finds a public address's port by the page's name, and the Webapp's page has another name
  const remote = await ctx.readRemoteAddresses?.();
  if (!remote || remote.names.length > 0) return leave("Hermes stays on the page its public address opens");

  /** Resolves to false when the ports aren't the ones the switch set. */
  const goBack = async (from: Note): Promise<boolean> => {
    try {
      const undone = await ctx.updateAppValues!((values) => {
        if (untouched(values, from)) Object.assign(values.network as Ports, structuredClone(from.before));
      });
      forget();
      return undone;
    } catch (error) {
      // The note stays, so the next update tries again
      ctx.log(`TrueNAS refused the dashboard: ${String(error)}`);
      return ctx.fail(
        "Hermes has no page right now: its Webapp didn't start and HexOS couldn't turn the old dashboard back on. In TrueNAS, edit Hermes, set Dashboard Port to Publish and Webapp Port to None, then save.",
      );
    }
  };

  if (switching) {
    let written: Note | undefined;
    let changed = false;
    try {
      changed = await ctx.updateAppValues!((values) => {
        if (!wantsWebapp(values)) return;
        const before = portsOf(values);
        if (!boundAddress(before.dashboard_port.host_ips, ctx.host)) return;
        const next = structuredClone(values);
        toWebapp(next);
        const switched = { before, wrote: portsOf(next) };
        // Before TrueNAS is asked, so a run that stops at any point after this is known
        writeNote(notePath, switched);
        written = switched;
        toWebapp(values);
      });
    } catch (error) {
      ctx.log(`Turning on the Webapp failed: ${String(error)}`);
      // TrueNAS keeps the settings of a change it refused, a taken port for one, so they go back too
      if (written) await goBack(written);
      ctx.fail("HexOS couldn't turn on Hermes's Webapp, so Hermes stays on its old dashboard.");
    }
    if (!changed || !written) return leave("Hermes stays on the page it opens now");
    note = written;
    await ctx.emitCheckpoint("switch");
  } else {
    await ctx.skipCheckpoint("switch", "Hermes already opens its Webapp");
  }

  const { host_ips, port_number } = note!.wrote.webapp_port;
  const url = `http://${boundAddress(host_ips, ctx.host)}:${port_number}/`;
  // Well inside the hook's own time, so a page that hangs still leaves room to go back
  const deadline = Date.now() + PATIENCE_MS;
  while (Date.now() < deadline) {
    const up = await fetch(url, { signal: AbortSignal.timeout(3_000) }).then(
      (response) => response.status < 500,
      () => false,
    );
    if (up) {
      forget();
      await ctx.emitCheckpoint("confirm");
      return;
    }
    await ctx.sleep(5_000);
  }
  if (!(await goBack(note!))) ctx.fail("Hermes's Webapp didn't answer. Its settings changed meanwhile, so HexOS left them.");
  ctx.fail("Hermes's Webapp didn't answer, so Hermes is back on its old dashboard.");
}
