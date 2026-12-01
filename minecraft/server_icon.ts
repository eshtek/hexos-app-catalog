// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { chownSync, existsSync, writeFileSync } from "node:fs";

import type { ContextMount, HookContext } from "../_lib/hook_context";

// Minecraft shows server-icon.png from the server's folder beside its name in the server list. A new
// server gets the HexOS logo there before its first start; an icon that's already there is kept.

const ICON_FILE = "server-icon.png";
/** The apps user and group TrueNAS runs the Minecraft container as. */
const APPS_ID = 568;
/** The HexOS logo, 64 by 64 pixels, the size Minecraft asks for. */
export const HEXOS_ICON_PNG =
  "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";

/** The server's folder: the chart mounts it at /data, so match its path when no container path is given. */
export function dataMount(mounts: ContextMount[]): ContextMount | undefined {
  return mounts.find((m) => m.containerPath === "/data") ?? mounts.find((m) => /\/minecraft(-\d+)?\/data$/.test(m.hostPath));
}

/** Writes the HexOS icon into the server's folder unless one is there. Answers whether it wrote it. */
export function seedIconFile(folder: string): boolean {
  const path = `${folder}/${ICON_FILE}`;
  if (existsSync(path)) return false;
  writeFileSync(path, Buffer.from(HEXOS_ICON_PNG, "base64"), { mode: 0o644 });
  chownSync(path, APPS_ID, APPS_ID);
  return true;
}

export async function seedIcon(ctx: HookContext) {
  await ctx.registerCheckpoints([{ id: "icon", message: "Giving the server the HexOS icon" }]);
  const folder = dataMount(ctx.mounts);
  if (!folder) {
    await ctx.skipCheckpoint("icon", "HexOS couldn't find the server's folder, so Minecraft shows its own icon");
    return;
  }
  // The icon is a nicety: a folder HexOS can't write to leaves Minecraft's own and the install goes on
  let wrote: boolean;
  try {
    wrote = seedIconFile(folder.localPath);
  } catch {
    await ctx.skipCheckpoint("icon", "HexOS couldn't write the icon, so Minecraft shows its own");
    return;
  }
  await ctx.emitCheckpoint("icon", wrote ? undefined : "The server keeps the icon it has");
}
