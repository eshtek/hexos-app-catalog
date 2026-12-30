// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { readFileSync } from "node:fs";

import type { HookContext } from "../_lib/hook_context";

/**
 * Makes one of the HexOS folders mounted under /sync the default for folders Syncthing is asked to
 * add. A fresh Syncthing has none, so a folder it accepts by itself lands inside the container and
 * goes with it. Read at Syncthing 2.2.0, the version TrueNAS pins.
 */

/** Syncthing's API key, which it writes at its first start. */
function apiKey(ctx: HookContext): string | undefined {
  const settings = ctx.mounts.find((m) => /\/syncthing(-\d+)?\/config$/.test(m.hostPath));
  if (!settings) return undefined;
  try {
    return readFileSync(`${settings.localPath}/config/config.xml`, "utf-8").match(/<apikey>([^<]+)<\/apikey>/)?.[1];
  } catch {
    return undefined;
  }
}

async function request<T>(ctx: HookContext, key: string, path: string, change?: unknown): Promise<T> {
  const response = await fetch(`${ctx.baseUrl}/rest/config${path}`, {
    method: change === undefined ? "GET" : "PATCH",
    headers: { "X-API-Key": key, "Content-Type": "application/json" },
    body: change === undefined ? undefined : JSON.stringify(change),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(text.slice(0, 200) || `${response.status} ${response.statusText}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

export async function configure(ctx: HookContext) {
  await ctx.registerCheckpoints([{ id: "folder", message: "Choosing where Syncthing keeps new folders" }]);
  await ctx.waitForApp("/rest/noauth/health");

  // Every Syncthing has its config mount, so an empty list means the folders couldn't be read
  if (ctx.mounts.length === 0) {
    ctx.fail("HexOS couldn't read Syncthing's folders. Before you accept a folder in Syncthing, check the app's storage settings for a path that is linked to a folder on your server, and put it there. Files on any other path can be lost.");
  }

  // The first mount in the script's order, Documents unless the owner turned that location off
  const folder = ctx.mounts.find((m) => m.containerPath?.startsWith("/sync/"))?.containerPath;
  if (!folder) return ctx.skipCheckpoint("folder", "Syncthing has no HexOS folder to keep new folders in");

  const key = apiKey(ctx);
  if (!key) ctx.fail("HexOS couldn't read Syncthing's settings, so choose each folder's path in Syncthing.");

  try {
    const current = await request<{ path: string }>(ctx, key, "/defaults/folder");
    const folders = await request<unknown[]>(ctx, key, "/folders");
    // A fresh Syncthing has a blank path. Any other, "~" included, came with settings from before this install.
    if (folders.length > 0 || current.path !== "") {
      return await ctx.skipCheckpoint("folder", "Syncthing keeps the folders it has");
    }
    await request(ctx, key, "/defaults/folder", { path: folder });
  } catch (error) {
    ctx.fail("Syncthing didn't take its default folder, so choose each folder's path in Syncthing.", [
      { label: "Reason", value: error instanceof Error ? error.message : String(error) },
    ]);
  }
  await ctx.emitCheckpoint("folder", `Syncthing keeps new folders in ${folder}`);
}
