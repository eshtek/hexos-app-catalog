// beszel-agent/connect_hub.ts
// connect hook: read the enrollment token a HexOS-installed Beszel Hub minted for
// itself (beszel-hub/post_install.ts), write it into this agent's own TOKEN_FILE,
// and restart so it picks the token up. Requires the Hub URL question to already be
// filled in - that still has to be typed once, since there's no way to inject a new
// env var into an already-created container from a hook.
import { readFileSync, writeFileSync } from "node:fs";

import type { ContextMount, HookContext } from "../_lib/hook_context";

function findMount(mounts: ContextMount[], containerPath: string, hostPathSuffix: string): ContextMount | undefined {
  return mounts.find((m) => m.containerPath === containerPath) ?? mounts.find((m) => m.hostPath.endsWith(hostPathSuffix));
}

export async function run(ctx: HookContext): Promise<void> {
  await ctx.registerCheckpoints([{ id: "connect", message: "Reading the Hub's enrollment token" }]);

  const hubMounts = await ctx.getInstalledAppMounts("beszel-hub");
  const hubData = findMount(hubMounts, "/beszel_data", "/beszel-hub/data");
  let token: string | null = null;
  if (hubData?.localPath) {
    try {
      token = readFileSync(`${hubData.localPath}/hexos_universal_token`, "utf-8").trim() || null;
    } catch {
      token = null;
    }
  }

  if (!token) {
    const msg = "The Hub hasn't minted an enrollment token yet - reinstall or re-run its own setup, then try this again";
    if (ctx.skip) ctx.skip(msg);
    ctx.fail(msg);
  }

  const ownData = findMount(ctx.mounts, "/var/lib/beszel-agent", "/beszel-agent/data");
  if (!ownData?.localPath) ctx.fail("HexOS couldn't find this agent's own data folder");

  const tokenPath = `${ownData.localPath}/hexos_token`;
  let current: string | null = null;
  try {
    current = readFileSync(tokenPath, "utf-8").trim() || null;
  } catch {
    current = null;
  }
  if (current === token) {
    // Converge rerun with nothing to do: the agent already has this token, so don't restart it.
    await ctx.emitCheckpoint("connect", "Already connected - the agent has this token");
    return;
  }

  writeFileSync(tokenPath, token, { mode: 0o600 });

  if (ctx.restartApp) await ctx.restartApp();
  await ctx.emitCheckpoint("connect", "Connected - restarting so the agent picks up the token");
}
