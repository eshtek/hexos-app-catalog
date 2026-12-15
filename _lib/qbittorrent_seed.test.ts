import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextMount, HookContext } from "./hook_context";
import { qbittorrent531Conf } from "./qbittorrent_conf_fixture";

// seed-webui, before qBittorrent's first start. A new qBittorrent saves to /downloads/qbittorrent,
// a path that reads as the owner's Downloads folder, and its two folders are there from the start.
// A qBittorrent whose settings were there before keeps where it saves.

const real = { ...fs };
/** Owner changes need root, so the test only records them. */
const owned: string[] = [];
let chownFails = false;
mock.module("node:fs", () => ({
  ...real,
  chownSync: (path: string) => {
    if (chownFails && path.includes("Downloads")) throw new Error("EPERM");
    owned.push(path);
  },
}));
const { seedWebUi } = await import("../qbittorrent/seed_webui");
afterAll(() => {
  mock.module("node:fs", () => real);
});

let root: string;
beforeEach(() => {
  root = real.mkdtempSync(join(tmpdir(), "qbittorrent-seed-"));
  owned.length = 0;
  chownFails = false;
});

function fakes(options: { settings?: string; downloadsAt?: string | null } = {}) {
  const config = join(root, "config");
  const downloads = join(root, "Downloads", "qbittorrent");
  real.mkdirSync(config, { recursive: true });
  real.mkdirSync(downloads, { recursive: true });
  if (options.settings !== undefined) {
    real.mkdirSync(join(config, "qBittorrent"));
    real.writeFileSync(join(config, "qBittorrent", "qBittorrent.conf"), options.settings);
  }
  const mounts: ContextMount[] = [{ containerPath: "/config", hostPath: "/mnt/pool/apps/qbittorrent/config", localPath: config }];
  const downloadsAt = options.downloadsAt === undefined ? "/downloads/qbittorrent" : options.downloadsAt;
  if (downloadsAt) mounts.push({ containerPath: downloadsAt, hostPath: "/mnt/pool/Downloads/qbittorrent", localPath: downloads });
  const ctx = {
    resourceId: "qbittorrent",
    catalogAppId: "qbittorrent",
    mounts,
    signIn: { username: "owner", password: "a-long-password" },
    registerCheckpoints: async () => {},
    emitCheckpoint: async () => {},
    skipCheckpoint: async () => {},
    log: () => {},
    fail: (message: string) => {
      throw new Error(message);
    },
  } as unknown as HookContext;
  return {
    ctx,
    downloads,
    settings: () => real.readFileSync(join(config, "qBittorrent", "qBittorrent.conf"), "utf-8"),
  };
}

test("a new qBittorrent saves to its folder of Downloads, with downloads in progress kept apart", async () => {
  const run = fakes();
  await seedWebUi(run.ctx);
  const settings = run.settings();
  expect(settings).toContain("Session\\DefaultSavePath=/downloads/qbittorrent/complete/");
  expect(settings).toContain("Session\\TempPath=/downloads/qbittorrent/incomplete/");
  expect(settings).toContain("Session\\TempPathEnabled=true");
  expect(settings).not.toContain("/config/Downloads");
});

test("a new qBittorrent's two download folders are made before it starts, owned by the apps user", async () => {
  const run = fakes();
  await seedWebUi(run.ctx);
  expect(real.readdirSync(run.downloads).sort()).toEqual(["complete", "incomplete"]);
  expect(owned).toContain(join(run.downloads, "complete"));
  expect(owned).toContain(join(run.downloads, "incomplete"));
});

test("a box that mounts only /config/Downloads still gets the folders in qBittorrent's folder of Downloads", async () => {
  const run = fakes({ downloadsAt: "/config/Downloads" });
  await seedWebUi(run.ctx);
  expect(real.readdirSync(run.downloads).sort()).toEqual(["complete", "incomplete"]);
});

test("without a Downloads mount the settings are still written", async () => {
  const run = fakes({ downloadsAt: null });
  await seedWebUi(run.ctx);
  expect(run.settings()).toContain("Session\\DefaultSavePath=/downloads/qbittorrent/complete/");
});

test("a qBittorrent whose settings were there before keeps where it saves, and no folders are made", async () => {
  const before = "[BitTorrent]\nSession\\DefaultSavePath=/config/Downloads/complete/\n\n[Preferences]\nWebUI\\AuthSubnetWhitelistEnabled=false\n";
  const run = fakes({ settings: before });
  await seedWebUi(run.ctx);
  const settings = run.settings();
  expect(settings).toContain("Session\\DefaultSavePath=/config/Downloads/complete/");
  expect(settings).not.toContain("/downloads/qbittorrent");
  expect(real.readdirSync(run.downloads)).toEqual([]);
});

test("a download folder HexOS can't hand to the apps user is taken back out, so qBittorrent makes its own", async () => {
  const run = fakes();
  chownFails = true;
  await seedWebUi(run.ctx);
  expect(real.readdirSync(run.downloads)).toEqual([]);
  expect(run.settings()).toContain("Session\\DefaultSavePath=/downloads/qbittorrent/complete/");
});

// qBittorrent 5.3.1 moves its WebUI settings to a [WebUI] section at first start and then ignores the old keys
const webUi = (settings: string) => settings.slice(settings.indexOf("[WebUI]"));
const preferences = (settings: string) => settings.slice(settings.indexOf("[Preferences]"), settings.indexOf("[WebUI]"));

test("a reinstall over qBittorrent 5.3.1's settings puts the chosen sign-in in its [WebUI] section, and keeps the whitelist switch", async () => {
  const run = fakes({ settings: qbittorrent531Conf({ username: "before", password: "old-password" }, false) });
  await seedWebUi(run.ctx);
  const settings = run.settings();
  expect(webUi(settings)).toContain("Username=owner\n");
  expect(webUi(settings)).not.toContain("Username=before");
  expect(webUi(settings).match(/^Password_PBKDF2=/gm)).toHaveLength(1);
  expect(webUi(settings)).toContain("AuthSubnetWhitelistEnabled=false");
  expect(preferences(settings)).not.toContain("WebUI\\");
});

test("qBittorrent 5.3.1's settings with HexOS's sign-in and no whitelist switch get the home network in their [WebUI] section", async () => {
  const conf = qbittorrent531Conf({ username: "admin", password: "admin" }).replace(/^AuthSubnetWhitelist.*\n/gm, "").replace(/^LocalHostAuth.*\n/m, "");
  const run = fakes({ settings: conf });
  Object.assign(run.ctx, { signIn: undefined });
  real.mkdirSync(join(root, "config", "hexos"));
  real.writeFileSync(join(root, "config", "hexos", "webui.json"), JSON.stringify({ username: "admin", password: "admin" }));
  await seedWebUi(run.ctx);
  const settings = run.settings();
  expect(webUi(settings)).toContain("AuthSubnetWhitelistEnabled=true");
  expect(webUi(settings)).toContain("LocalHostAuth=false");
  expect(preferences(settings)).not.toContain("WebUI\\");
});

test("a reinstall over settings from before qBittorrent 5 puts the chosen sign-in under [Preferences] as WebUI keys", async () => {
  const run = fakes({ settings: "[Preferences]\nWebUI\\AuthSubnetWhitelistEnabled=false\nWebUI\\Username=before\n" });
  await seedWebUi(run.ctx);
  const settings = run.settings();
  expect(settings).toContain("WebUI\\Username=owner\n");
  expect(settings).not.toContain("Username=before");
  expect(settings).toMatch(/^WebUI\\Password_PBKDF2="@ByteArray\(/m);
  expect(settings).toContain("WebUI\\AuthSubnetWhitelistEnabled=false");
  expect(settings).not.toContain("[WebUI]");
});
