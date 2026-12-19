// onBeforeInstall: if a license code was entered at install, write it to
// /data/data/tmm.lic before the container is ever created, so the app boots
// already licensed - no restart needed, and no unlicensed first run. Blank
// license -> do nothing (free version). Only runs on a fresh install, so an
// existing install's tmm.lic is never touched by this.
//
// /data/data, not /data: confirmed against a live instance that tinyMediaManager
// reads its license from its own settings folder - the same place as tmm.json and
// movies.db - one level below the content folder (/data) the chart mounts, even
// though every guide (including this image's own install question) says to drop
// tmm.lic at the content folder's root. A license sitting there is silently
// never picked up; nothing logs that it was ignored.
import { chownSync, mkdirSync, writeFileSync } from "node:fs";

import type { ContextMount, HookContext } from "../_lib/hook_context";

const APPS_UID = 568;

/** Hooks run as root on the host; chown is a no-op anywhere else (a non-root test run), so ignore EPERM there. */
function chownBestEffort(path: string): void {
  try {
    chownSync(path, APPS_UID, APPS_UID);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EPERM") throw err;
  }
}

/** tinyMediaManager's data folder is mounted at /data; its settings (and the license) live in /data/data. */
function dataMount(mounts: ContextMount[]): ContextMount | undefined {
  return (
    mounts.find((m) => m.containerPath === "/data") ??
    mounts.find((m) => m.hostPath.endsWith("/tiny-media-manager/data"))
  );
}

/** The license the owner typed, carried through app_values (additional_envs). */
function license(values: Record<string, unknown> | undefined): string | null {
  const tmm = (values?.tiny_media_manager ?? {}) as {
    additional_envs?: Array<{ name?: string; value?: string }>;
  };
  const entry = (tmm.additional_envs ?? []).find((e) => e?.name === "HEXOS_TMM_LICENSE");
  const code = typeof entry?.value === "string" ? entry.value.trim() : "";
  return code.length > 0 ? code : null;
}

export async function run(ctx: HookContext) {
  await ctx.registerCheckpoints([{ id: "license", message: "Applying your tinyMediaManager license" }]);

  const values = ctx.getAppValues ? await ctx.getAppValues().catch(() => undefined) : undefined;
  const code = license(values);

  if (!code) {
    const msg = "No license entered - running the free version";
    if (ctx.skipCheckpoint) await ctx.skipCheckpoint("license", msg);
    else await ctx.emitCheckpoint("license", msg);
    return;
  }

  const data = dataMount(ctx.mounts);
  if (!data) ctx.fail("HexOS couldn't find tinyMediaManager's data folder");

  const settingsDir = `${data!.localPath}/data`;
  const licensePath = `${settingsDir}/tmm.lic`;
  mkdirSync(settingsDir, { recursive: true });
  chownBestEffort(settingsDir);
  // No trailing newline, per the tinyMediaManager docs.
  writeFileSync(licensePath, code, { mode: 0o600 });
  chownBestEffort(licensePath);
  ctx.log("Wrote tinyMediaManager license to /data/data/tmm.lic before first start");

  await ctx.emitCheckpoint("license", "License applied; tinyMediaManager will start already licensed");
}
