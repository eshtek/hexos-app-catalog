import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dataMount, HEXOS_ICON_PNG, seedIconFile } from "../minecraft/server_icon";

// A new Minecraft server gets the HexOS logo as its server-icon.png before its first start

describe("the HexOS server icon", () => {
  test("is a 64 by 64 PNG, the only size Minecraft shows", () => {
    const png = Buffer.from(HEXOS_ICON_PNG, "base64");
    expect(png.subarray(1, 4).toString("ascii")).toBe("PNG");
    expect(png.readUInt32BE(16)).toBe(64);
    expect(png.readUInt32BE(20)).toBe(64);
  });

  test("is found in the server's folder by its container path, or by its path on the pool", () => {
    const pool = { hostPath: "/mnt/fast/apps/minecraft-2/data", containerPath: null, localPath: "/host/mnt/fast/apps/minecraft-2/data" };
    const mounted = { hostPath: "/mnt/fast/other", containerPath: "/data", localPath: "/host/mnt/fast/other" };
    expect(dataMount([pool])).toBe(pool);
    expect(dataMount([pool, mounted])).toBe(mounted);
    expect(dataMount([{ hostPath: "/mnt/fast/apps/minecraft/backups", containerPath: null, localPath: "/x" }])).toBeUndefined();
  });

  test("leaves an icon the server already has", () => {
    const folder = mkdtempSync(`${tmpdir()}/minecraft-icon-`);
    writeFileSync(`${folder}/server-icon.png`, "mine");
    expect(seedIconFile(folder)).toBe(false);
    expect(readFileSync(`${folder}/server-icon.png`, "utf-8")).toBe("mine");
  });
});
