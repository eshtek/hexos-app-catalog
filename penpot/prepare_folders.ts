// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { chownSync, statSync } from "node:fs";

import type { ContextMount, HookContext } from "../_lib/hook_context";

/**
 * Penpot's backend and exporter run as their image's own user (1001), with the apps group (568)
 * added by TrueNAS. HexOS lets the apps user into a folder with an ACL entry and leaves root as its
 * owner and group, so the backend had no way into its uploads folder: every image upload failed
 * with AccessDeniedException on /opt/data/assets. The folder itself is handed to apps here, user
 * and group, and what Penpot then makes in it is its own. Read at chart 1.5.81 (Penpot 2.19).
 */

const APPS_ID = 568;

/** Penpot's uploads folder among the app's mounts. */
export const assetsMount = (mounts: readonly ContextMount[]): ContextMount | undefined =>
  mounts.find((mount) => mount.containerPath === "/opt/data/assets") ?? mounts.find((mount) => /\/penpot(-\d+)?\/assets$/.test(mount.hostPath));

export async function prepare(ctx: HookContext) {
  await ctx.registerCheckpoints([{ id: "folders", message: "Folders ready" }]);
  const assets = assetsMount(ctx.mounts);
  // The folder was handed over at install, so an update goes on when HexOS can't list the folders
  if (!assets && ctx.event === "onBeforeUpgrade") {
    await ctx.skipCheckpoint("folders", "HexOS couldn't find Penpot's uploads folder, so it stays as it is");
    return;
  }
  if (!assets) ctx.fail("HexOS couldn't find Penpot's uploads folder.");
  try {
    const { uid, gid } = statSync(assets.localPath);
    if (uid !== APPS_ID || gid !== APPS_ID) chownSync(assets.localPath, APPS_ID, APPS_ID);
  } catch (error) {
    ctx.fail("HexOS couldn't prepare Penpot's uploads folder.", [{ label: "Reason", value: error instanceof Error ? error.message : String(error) }]);
  }
  await ctx.emitCheckpoint("folders");
}
