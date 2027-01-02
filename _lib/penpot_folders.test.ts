import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ContextMount, HookContext } from "./hook_context";

// Penpot's backend runs as its image's user (1001) with the apps group (568) added. HexOS leaves a
// folder it makes to root and lets the apps user in with an ACL entry, so the hook hands the uploads
// folder itself to apps, user and group (penpot/prepare_folders.ts).

const real = { ...fs };
const { mkdirSync, mkdtempSync, readFileSync, rmSync } = real;
const script = JSON.parse(readFileSync(new URL("../penpot.json", import.meta.url), "utf-8"));

/** Owner changes need root, so the test says who owns the folder and records what the hook asks for. */
let owner: [number, number];
let handed: Array<[string, number, number]>;
/** When set, the owner change is refused, as on a folder HexOS can't change. */
let refused = false;
mock.module("node:fs", () => ({
  ...real,
  statSync: (path: string) => ({ ...real.statSync(path), uid: owner[0], gid: owner[1] }),
  chownSync: (path: string, uid: number, gid: number) => {
    if (refused) throw new Error("EPERM: operation not permitted, chown");
    handed.push([path, uid, gid]);
  },
}));
const folders = await import("../penpot/prepare_folders");
const { assetsMount, prepare } = folders;
afterAll(() => {
  mock.module("node:fs", () => real);
});

let root: string;
let assets: string;
let checkpoints: string[];

const mount = (hostPath: string, containerPath: string | null = null, localPath = assets): ContextMount => ({ hostPath, containerPath, localPath });

function ctx(mounts: ContextMount[], event = "onBeforeInstall"): HookContext {
  return {
    event,
    mounts,
    skipCheckpoint: async (id: string) => {
      checkpoints.push(`skipped:${id}`);
    },
    registerCheckpoints: async () => {},
    emitCheckpoint: async (id: string) => {
      checkpoints.push(id);
    },
    fail: (message: string, context?: Array<{ label: string; value: string }>) => {
      throw new Error(context?.length ? `${message} (${context.map((each) => each.value).join(", ")})` : message);
    },
  } as unknown as HookContext;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "penpot-"));
  assets = join(root, "assets");
  mkdirSync(assets);
  checkpoints = [];
  owner = [0, 0];
  handed = [];
  refused = false;
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("Penpot's uploads folder among its mounts", () => {
  const database = mount("/mnt/pool/Applications/penpot/postgres_data");

  test("is found by its host path, which is all a chart app's own storage gives", () => {
    const found = mount("/mnt/pool/Applications/penpot/assets");
    expect(assetsMount([database, found])).toBe(found);
  });

  test("is found on a second copy of Penpot", () => {
    const found = mount("/mnt/pool/Applications/penpot-2/assets");
    expect(assetsMount([database, found])).toBe(found);
  });

  test("is found by its place in the container when HexOS gives one", () => {
    const found = mount("/mnt/pool/somewhere/else", "/opt/data/assets");
    expect(assetsMount([database, found])).toBe(found);
  });

  test("isn't the database's folder, or another app's assets", () => {
    expect(assetsMount([database, mount("/mnt/pool/Applications/penpot/assets/old"), mount("/mnt/pool/Applications/notpenpot/assets")])).toBeUndefined();
  });
});

describe("Penpot's folder hook", () => {
  test("stops when HexOS gives it no uploads folder", async () => {
    await expect(prepare(ctx([mount("/mnt/pool/Applications/penpot/postgres_data")]))).rejects.toThrow("HexOS couldn't find Penpot's uploads folder.");
    expect(checkpoints).toHaveLength(0);
  });

  test("lets an update go on when HexOS gives it no folders, since the install handed the folder over", async () => {
    await prepare(ctx([], "onBeforeUpgrade"));
    expect(checkpoints).toEqual(["skipped:folders"]);
    expect(handed).toHaveLength(0);
  });

  test("stops with the reason when the owner change is refused", async () => {
    refused = true;
    await expect(prepare(ctx([mount("/mnt/pool/Applications/penpot/assets")]))).rejects.toThrow("HexOS couldn't prepare Penpot's uploads folder. (EPERM");
    expect(checkpoints).toHaveLength(0);
  });

  test("stops with the reason when the folder isn't there", async () => {
    rmSync(assets, { recursive: true });
    await expect(prepare(ctx([mount("/mnt/pool/Applications/penpot/assets")]))).rejects.toThrow("HexOS couldn't prepare Penpot's uploads folder. (ENOENT");
    expect(checkpoints).toHaveLength(0);
  });

  test("hands a folder root owns to apps, user and group, the folder itself and nothing in it", async () => {
    await prepare(ctx([mount("/mnt/pool/Applications/penpot/assets")]));
    expect(handed).toEqual([[assets, 568, 568]]);
    expect(checkpoints).toEqual(["folders"]);
  });

  test("hands over a folder that is apps by user but root by group", async () => {
    owner = [568, 0];
    await prepare(ctx([mount("/mnt/pool/Applications/penpot/assets")]));
    expect(handed).toEqual([[assets, 568, 568]]);
  });

  test("leaves a folder that is already apps as it is, at every update", async () => {
    owner = [568, 568];
    await prepare(ctx([mount("/mnt/pool/Applications/penpot/assets")]));
    expect(handed).toHaveLength(0);
    expect(checkpoints).toEqual(["folders"]);
  });
});

describe("Penpot's script", () => {
  const hook = script.hooks.find((each: { id: string }) => each.id === "prepare-folders");

  test("prepares the folder before the first start and before each update", () => {
    expect(hook).toMatchObject({ events: ["onBeforeInstall", "onBeforeUpgrade"], script: "penpot/prepare_folders.ts" });
    // The validator checks only that the entrypoint is text, not that the file exports it
    expect(typeof (folders as Record<string, unknown>)[hook.entrypoint]).toBe("function");
  });

  test("the folder the hook hands over is the one the script makes and mounts", () => {
    const made = script.ensure_directories_exists.map((each: { path: string }) => each.path.replace(/\$LOCATION\((\w+)\)/, "/mnt/pool/$1"));
    const found = assetsMount(made.map((path: string) => mount(path)));
    expect(found?.hostPath).toBe("/mnt/pool/ApplicationsCapacity/penpot/assets");
    expect(script.app_values.storage.assets).toBe("$HOST_PATH($LOCATION(ApplicationsCapacity)/penpot/assets)");
  });

  // A list in a script replaces the chart's whole, and the chart fails its render on a name given
  // twice or one that already starts with enable- or disable-
  const flags: Array<{ enable: unknown; name: string }> = script.app_values.penpot.flags;
  const flag = (name: string) => flags.find((each) => each.name === name)?.enable;

  test("each flag is named once, without the enable- or disable- the chart adds", () => {
    const names = flags.map((each) => each.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((name) => /^(enable|disable)-/.test(name))).toEqual([]);
  });

  // The chart sets PENPOT_TELEMETRY_ENABLED itself, so only the flag turns the reports off; with the
  // admin console on and no console service, Penpot refuses every dashboard request
  test("Penpot sends no reports home, and its admin console stays off", () => {
    expect(flag("telemetry")).toBe(false);
    expect(flag("admin-console")).toBe(false);
  });

  // Penpot picks plain or secure session cookies from the address, so an https one gets secure cookies
  test("the session cookie's kind is left to Penpot, and sign-ups to the owner's answer", () => {
    expect(flag("secure-session-cookies")).toBeUndefined();
    expect(flag("registration")).toBe("$QUESTION(sign_ups)");
  });
});
