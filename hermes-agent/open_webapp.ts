// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import type { HookContext } from "../_lib/hook_context";

/**
 * Moves an installed Hermes from its old dashboard, which the vendor is removing, to its Webapp. An
 * app update keeps the app's own TrueNAS settings, so an app installed before the script published
 * the Webapp would stay on the dashboard, and Launch would open nothing once that is gone.
 *
 * An owner who turns the dashboard back on is moved again at the next update.
 *
 * The Webapp takes the dashboard's sign-in. If it can't be turned on or doesn't answer, the dashboard stays.
 */

const WEBAPP_PORT = 30629;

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

export async function afterUpdate(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "switch", message: "Turning on Hermes's Webapp" },
    { id: "confirm", message: "Checking the Webapp answers" },
  ]);
  const before = typeof ctx.updateAppValues === "function" ? await ctx.getAppValues?.() : undefined;
  if (!before || !wantsWebapp(before)) {
    await ctx.skipCheckpoint("switch", "Hermes stays on the page it opens now");
    await ctx.skipCheckpoint("confirm");
    return;
  }
  // TrueNAS keeps the settings of a change it refused, a taken port for one, so they go back too
  const goBack = () =>
    ctx.updateAppValues!((values) => {
      const network = values.network as Record<string, unknown>;
      const old = before.network as Record<string, unknown>;
      network.dashboard_port = old.dashboard_port;
      network.webapp_port = old.webapp_port;
    });
  try {
    await ctx.updateAppValues!(toWebapp);
  } catch (error) {
    ctx.log(`TrueNAS refused the Webapp: ${String(error)}`);
    await goBack();
    ctx.fail("TrueNAS couldn't turn on Hermes's Webapp, so Hermes stays on its old dashboard.");
  }
  await ctx.emitCheckpoint("switch");

  // At most five minutes, so a page that hangs still leaves the hook time to go back
  for (let attempt = 0; attempt < 37; attempt++) {
    const up = await fetch(`http://${ctx.host}:${WEBAPP_PORT}/`, { signal: AbortSignal.timeout(3_000) }).then(
      (response) => response.status < 500,
      () => false,
    );
    if (up) {
      await ctx.emitCheckpoint("confirm");
      return;
    }
    await ctx.sleep(5_000);
  }
  await goBack();
  ctx.fail("Hermes's Webapp didn't answer, so Hermes is back on its old dashboard.");
}
