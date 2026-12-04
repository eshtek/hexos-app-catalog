import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dataMount, seedWhitelistOn, WHITELIST_ON } from "../minecraft/whitelist_on";

// A new Minecraft server starts with its whitelist on: server.properties is started with that one
// line before the first start, and a server that already has settings keeps them.

describe("a new server's whitelist", () => {
  test("is found in the server's folder by its container path, or by its path on the pool", () => {
    const pool = { hostPath: "/mnt/fast/apps/minecraft-2/data", containerPath: null, localPath: "/host/mnt/fast/apps/minecraft-2/data" };
    const mounted = { hostPath: "/mnt/fast/other", containerPath: "/data", localPath: "/host/mnt/fast/other" };
    expect(dataMount([pool])).toBe(pool);
    expect(dataMount([pool, mounted])).toBe(mounted);
    expect(dataMount([{ hostPath: "/mnt/fast/apps/minecraft/backups", containerPath: null, localPath: "/x" }])).toBeUndefined();
  });

  test("starts on, as the one line of a settings file Minecraft fills in", () => {
    const folder = mkdtempSync(`${tmpdir()}/minecraft-whitelist-`);
    // chown to the apps user needs root, so only the write is checked here when it can't be done
    let wrote = false;
    try {
      wrote = seedWhitelistOn(folder);
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe("EPERM");
    }
    expect(readFileSync(`${folder}/server.properties`, "utf-8")).toBe(WHITELIST_ON);
    expect(WHITELIST_ON).toBe("white-list=true\n");
    expect(statSync(`${folder}/server.properties`).mode & 0o777).toBe(0o644);
    if (wrote) expect(seedWhitelistOn(folder)).toBe(false);
  });

  test("is left alone on a server that already has settings", () => {
    const folder = mkdtempSync(`${tmpdir()}/minecraft-whitelist-`);
    writeFileSync(`${folder}/server.properties`, "white-list=false\nmotd=Mine\n");
    expect(seedWhitelistOn(folder)).toBe(false);
    expect(readFileSync(`${folder}/server.properties`, "utf-8")).toBe("white-list=false\nmotd=Mine\n");
  });
});
