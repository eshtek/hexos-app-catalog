// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { chownSync, existsSync, writeFileSync } from "node:fs";

import type { ContextMount, HookContext } from "../_lib/hook_context";

// A new Minecraft server starts with its whitelist on, so only the players its owner adds can join.
// The owner turns it off from the Players tab, and that sticks.
//
// It is set once, as the first line of server.properties, before the server's first start: the
// image adds its own settings to a file that is there and Minecraft fills in the rest. An environment
// variable would be simpler and wrong: the image writes each variable into server.properties on
// every start, so the owner's "off" would be undone by the next restart.

const PROPERTIES_FILE = "server.properties";
/** The apps user and group TrueNAS runs the Minecraft container as. */
const APPS_ID = 568;
export const WHITELIST_ON = "white-list=true\n";

/** The server's folder: the chart mounts it at /data, so match its path when no container path is given. */
export function dataMount(mounts: ContextMount[]): ContextMount | undefined {
  return mounts.find((m) => m.containerPath === "/data") ?? mounts.find((m) => /\/minecraft(-\d+)?\/data$/.test(m.hostPath));
}

/** Starts server.properties with the whitelist on unless the server has one. Answers whether it wrote it. */
export function seedWhitelistOn(folder: string): boolean {
  const path = `${folder}/${PROPERTIES_FILE}`;
  // A server with settings of its own, from an earlier install or a world brought over, keeps them
  if (existsSync(path)) return false;
  writeFileSync(path, WHITELIST_ON, { mode: 0o644 });
  chownSync(path, APPS_ID, APPS_ID);
  return true;
}

export async function whitelistOn(ctx: HookContext) {
  await ctx.registerCheckpoints([{ id: "whitelist", message: "Turning on the whitelist" }]);
  const folder = dataMount(ctx.mounts);
  if (!folder) {
    await ctx.skipCheckpoint("whitelist", "HexOS couldn't find the server's folder, so its whitelist starts off");
    return;
  }
  // A folder HexOS can't write to leaves Minecraft's own default, and the install goes on
  let wrote: boolean;
  try {
    wrote = seedWhitelistOn(folder.localPath);
  } catch {
    await ctx.skipCheckpoint("whitelist", "HexOS couldn't write the server's settings, so its whitelist starts off");
    return;
  }
  await ctx.emitCheckpoint("whitelist", wrote ? undefined : "The server keeps the settings it has");
}
