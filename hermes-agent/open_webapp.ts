// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import type { HookContext } from "../_lib/hook_context";

/**
 * Moves an installed Hermes from its old dashboard, which the vendor is removing, to its Webapp. An
 * app update keeps the app's own TrueNAS settings, so an app installed before the script published
 * the Webapp would stay on the dashboard, and Launch would open nothing once that is gone.
 *
 * An owner who turns the dashboard back on is moved again at the next update.
 *
 * The Webapp takes the dashboard's sign-in. If it can't be turned on or doesn't answer, the dashboard comes
 * back. That includes a Webapp an earlier run turned on without finishing.
 */

const WEBAPP_PORT = 30629;
const PATIENCE_MS = 300_000;

interface Port {
  bind_mode?: string;
  port_number?: number;
  host_ips?: unknown[];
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

/** Whether the app opens the Webapp and has a dashboard to go back to. */
function onWebapp(values: Record<string, unknown>, port?: number): boolean {
  const network = values.network as Record<string, Port | undefined> | undefined;
  const hermes = values.hermes_agent as { enable_basic_auth?: unknown } | undefined;
  return (
    network?.dashboard_port?.bind_mode === "" &&
    network.webapp_port?.bind_mode === "published" &&
    (port === undefined || network.webapp_port.port_number === port) &&
    hermes?.enable_basic_auth === true
  );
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
  const before = typeof ctx.updateAppValues === "function" ? await ctx.getAppValues?.() : undefined;
  const switching = !!before && wantsWebapp(before);
  if (!before || (!switching && !onWebapp(before))) return leave("Hermes stays on the page it opens now");
  // HexOS finds a public address's port by the page's name, and the Webapp's page has another name
  const remote = await ctx.readRemoteAddresses?.();
  if (!remote || remote.names.length > 0) return leave("Hermes stays on the page its public address opens");

  const network = before.network as Record<string, Port>;
  const port = switching ? WEBAPP_PORT : network.webapp_port.port_number;
  const address = boundAddress((switching ? network.dashboard_port : network.webapp_port).host_ips, ctx.host);
  if (!address || !port) return leave("HexOS can't check Hermes's page at the address it uses");

  /** Resolves to false when there was nothing of this run's to undo. */
  const goBack = async (): Promise<boolean> => {
    try {
      return await ctx.updateAppValues!((values) => {
        // Ports the owner changed meanwhile are theirs
        if (!onWebapp(values, port)) return;
        const now = values.network as Record<string, Port>;
        const { host_ips } = now.webapp_port;
        now.dashboard_port = { ...now.dashboard_port, bind_mode: "published", ...(host_ips ? { host_ips } : {}) };
        now.webapp_port = { ...now.webapp_port, bind_mode: "" };
      });
    } catch (error) {
      ctx.log(`TrueNAS refused the dashboard: ${String(error)}`);
      return ctx.fail(
        "Hermes has no page right now: its Webapp didn't start and HexOS couldn't turn the old dashboard back on. In TrueNAS, edit Hermes, set Dashboard Port to Publish and Webapp Port to None, then save.",
      );
    }
  };

  if (switching) {
    let changed = false;
    try {
      changed = await ctx.updateAppValues!(toWebapp);
    } catch (error) {
      ctx.log(`TrueNAS refused the Webapp: ${String(error)}`);
      // TrueNAS keeps the settings of a change it refused, a taken port for one, so they go back too
      await goBack();
      ctx.fail("TrueNAS couldn't turn on Hermes's Webapp, so Hermes stays on its old dashboard.");
    }
    if (!changed) return leave("Hermes's settings changed during the update, so HexOS left them");
    await ctx.emitCheckpoint("switch");
  } else {
    await ctx.skipCheckpoint("switch", "Hermes already opens its Webapp");
  }

  // Well inside the hook's own time, so a page that hangs still leaves room to go back
  const deadline = Date.now() + PATIENCE_MS;
  while (Date.now() < deadline) {
    const up = await fetch(`http://${address}:${port}/`, { signal: AbortSignal.timeout(3_000) }).then(
      (response) => response.status < 500,
      () => false,
    );
    if (up) {
      await ctx.emitCheckpoint("confirm");
      return;
    }
    await ctx.sleep(5_000);
  }
  if (!(await goBack())) ctx.fail("Hermes's Webapp didn't answer. Its settings changed meanwhile, so HexOS left them.");
  ctx.fail("Hermes's Webapp didn't answer, so Hermes is back on its old dashboard.");
}
