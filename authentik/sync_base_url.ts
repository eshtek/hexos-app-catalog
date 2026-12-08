// authentik/sync_base_url.ts
// Keeps AUTHENTIK_WEB__BASE_URL pointed at wherever this app is actually
// reachable: its HexOS Anywhere address once one is turned on, or this
// server's own LAN address otherwise. Authentik 2026.11 refuses to start
// without a Base URL, so this also covers a fresh install before Anywhere
// is ever turned on.
//
// Declared with rerunsOn: ["remote-address"], so the platform re-runs this
// on its own whenever the app's Anywhere address is turned on, off, or
// changed - no admin login, no manual edit of the install script's answers.
import type { HookContext } from "../_lib/hook_context";

const ENV_NAME = "AUTHENTIK_WEB__BASE_URL";

export async function run(ctx: HookContext): Promise<void> {
  await ctx.registerCheckpoints([{ id: "base-url", message: "Checking Base URL" }]);

  // ctx.baseUrl is HexOS's own http://{lan-ip}:{port} convenience value -
  // the fallback for as long as Anywhere isn't turned on for this app.
  let target = ctx.baseUrl;

  if (ctx.readRemoteAddresses) {
    try {
      const { names } = await ctx.readRemoteAddresses();
      if (names.length > 0) target = `https://${names[0]}`;
    } catch (err) {
      ctx.log(`Could not read Anywhere addresses: ${String(err)}`);
    }
  }

  if (!target) {
    await ctx.skipCheckpoint?.("base-url", "No address available yet");
    return;
  }

  if (!ctx.updateAppValues) {
    await ctx.skipCheckpoint?.("base-url", "This HexOS version can't update settings from a hook");
    return;
  }

  const changed = await ctx.updateAppValues((values) => {
    const authentik = ((values as Record<string, unknown>).authentik ??= {}) as {
      additional_envs?: Array<{ name?: string; value?: string }>;
    };
    const envs = (authentik.additional_envs ??= []);
    const entry = envs.find((e) => e?.name === ENV_NAME);
    if (entry) entry.value = target;
    else envs.push({ name: ENV_NAME, value: target });
  });

  await ctx.emitCheckpoint(
    "base-url",
    changed ? `Base URL set to ${target}` : `Base URL already ${target}`,
  );
}
